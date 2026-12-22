import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import {
  APPLY_PAGE_GUARD_DISMISS_FN,
  FORBIDDEN_AUTO_DISMISS_RE,
  isForbiddenAutoDismissText,
  matchesTextPattern,
  matchesUrlPattern,
  normalizePageGuards,
  resolveEffectivePageGuards,
  type PageGuardApplied,
  type PageGuardRule,
} from '../../skills/autoskill/app/autoskill/page-guards.mts';
import { MARK_CLICKABLES_JS } from '../../skills/autoskill/app/autoskill/recorder/dom-discover.mts';
import { filterSnapshotLines, parseAriaSnapshotRefs } from '../../skills/autoskill/app/autoskill/recorder/page-actions.mts';
import { DISMISS_POST_LOGIN_NOTICE_FN } from '../../skills/autoskill/app/autoskill/replay/ui-actions.mts';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const DOM_JS_SOURCE = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/replay/dom.js'), 'utf8');

// Deterministic Mulberry32 PRNG with env-overridable seed for reproducible replay.
const DEFAULT_SEED = 0x51a7c3d9;
const rawSeed = process.env.AUTOSKILL_PBT_SEED;
const BASE_SEED = rawSeed !== undefined && rawSeed.trim() !== ''
  ? (Number.parseInt(rawSeed, 10) >>> 0)
  : DEFAULT_SEED;

function createRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const idx = randInt(rng, 0, items.length - 1);
  const val = items[idx];
  if (val === undefined) throw new Error('pick() called on empty array');
  return val;
}

function shrinkValue<T>(initial: T, candidates: (value: T) => T[], fails: (value: T) => boolean): T {
  let current = initial;
  for (let step = 0; step < 64; step += 1) {
    const nextList = candidates(current);
    let improved = false;
    for (const candidate of nextList) {
      if (fails(candidate)) {
        current = candidate;
        improved = true;
        break;
      }
    }
    if (!improved) break;
  }
  return current;
}

function shrinkString(s: string): string[] {
  if (s.length <= 1) return [];
  const half = Math.floor(s.length / 2);
  return [s.slice(0, half), s.slice(half), s.slice(1), s.slice(0, -1)];
}

function shrinkArray<T>(arr: readonly T[]): T[][] {
  if (arr.length === 0) return [];
  const out: T[][] = [];
  if (arr.length > 1) {
    const half = Math.floor(arr.length / 2);
    out.push(arr.slice(0, half), arr.slice(half));
  }
  for (let i = 0; i < Math.min(arr.length, 6); i += 1) {
    out.push([...arr.slice(0, i), ...arr.slice(i + 1)]);
  }
  return out;
}

function extractInlineRegex(fn: (...args: never[]) => unknown, varName: string): RegExp {
  const src = fn.toString();
  const re = new RegExp(`const\\s+${varName}\\s*=\\s*/((?:\\\\.|[^/\\\\])+)/([gimsuy]*);`);
  const match = re.exec(src);
  if (!match || !match[1]) {
    throw new Error(`Failed to extract inline regex "${varName}" from function source`);
  }
  return new RegExp(match[1], match[2] ?? '');
}

const SAFE_ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789_-';
const UNICODE_SAFE_TOKENS = [
  '测试', '演示', '公告', '欢迎', '版本', '维护', '升级', '通知', '说明', '数据', '定期', '重置',
  '★', '·', '—', '（', '）', '2026', 'v2.4', 'alpha', 'beta', 'sandbox', 'demo', 'notice', 'tip',
] as const;

const DANGEROUS_KEYWORDS = [
  '删除', '移除', '注销', '清空', '撤销', '卸载', '作废', '解绑', '停用', '禁用账号',
  '确认支付', '确认下单', 'delete', 'remove', 'destroy', 'uninstall', 'revoke',
  '操作失败', '保存失败', '提交失败', '请求失败', '系统异常', '服务器错误',
  '权限不足', '无权访问', '余额不足', '校验不通过', '不能为空', '请填写', '请输入',
  'operation failed', 'permission denied', 'access denied', 'forbidden', 'validation failed',
] as const;

const BENIGN_TEMPLATES = [
  '温馨提示：本系统为测试站点，数据会定期重置',
  '系统公告：演示环境每晚 02:00 进行例行维护',
  '欢迎使用沙箱平台 v2.4，点击知道了继续浏览',
  '通知：新版本上线说明，仅供内部体验',
  'Announcement: Demo sandbox resets daily at 00:00 UTC',
  'Notice: Welcome to the staging environment',
] as const;

function randomId(rng: () => number): string {
  const first = SAFE_ID_CHARS[randInt(rng, 0, 35)] ?? 'g';
  const len = randInt(rng, 0, 12);
  let rest = '';
  for (let i = 0; i < len; i += 1) {
    rest += SAFE_ID_CHARS[randInt(rng, 0, SAFE_ID_CHARS.length - 1)] ?? 'a';
  }
  return first + rest;
}

function randomBenignText(rng: () => number, minTokens = 0, maxTokens = 4): string {
  const n = randInt(rng, minTokens, maxTokens);
  const parts: string[] = [];
  for (let i = 0; i < n; i += 1) {
    parts.push(pick(rng, UNICODE_SAFE_TOKENS));
  }
  return parts.join(' ');
}

function randomValidRule(rng: () => number, id: string): Record<string, unknown> {
  const kind = rng() < 0.7 ? 'dismiss_modal' : 'relogin';
  const rule: Record<string, unknown> = {
    id,
    kind,
  };
  if (rng() < 0.7) rule.name = randomBenignText(rng, 1, 3);
  if (rng() < 0.7) rule.enabled = rng() < 0.8;
  if (rng() < 0.7) rule.trigger = pick(rng, ['on_open', 'on_occluded', 'both'] as const);
  if (rng() < 0.5) rule.url_pattern = pick(rng, ['', '/admin', '/orders|/home', 'example.test']);
  if (kind === 'dismiss_modal') {
    const mode = randInt(rng, 0, 2);
    if (mode === 0 || mode === 2) rule.overlay_selector = pick(rng, ['.layui-layer-dialog', '.el-dialog', '[role="dialog"]']);
    if (mode === 1 || mode === 2) rule.text_match = randomBenignText(rng, 1, 2);
    const dMode = randInt(rng, 0, 2);
    if (dMode === 0 || dMode === 2) rule.dismiss_selector = pick(rng, ['.layui-layer-btn0', 'button.ok']);
    if (dMode === 1 || dMode === 2) rule.dismiss_text = pick(rng, ['知道了', '我知道了', '确定', 'OK']);
  } else {
    const rMode = randInt(rng, 0, 2);
    if (rMode === 0) rule.url_pattern = '/login';
    if (rMode === 1) rule.overlay_selector = '.relogin-modal';
    if (rMode === 2) rule.text_match = '会话已超时|请重新登录';
  }
  return rule;
}

function randomInvalidRuleArray(rng: () => number): unknown {
  const fault = randInt(rng, 0, 7);
  if (fault === 0) return pick(rng, [null, 'str', 123, { a: 1 }]);
  if (fault === 1) {
    return Array.from({ length: 33 }, (_, i) => ({
      id: `g-${i}`,
      kind: 'dismiss_modal',
      text_match: '公告',
      dismiss_text: '知道了',
    }));
  }
  if (fault === 2) {
    return [
      { id: 'dup-id', kind: 'dismiss_modal', text_match: '公告', dismiss_text: '知道了' },
      { id: 'dup-id', kind: 'relogin', url_pattern: '/login' },
    ];
  }
  if (fault === 3) {
    return [{ id: 'overlen', kind: 'dismiss_modal', text_match: '测'.repeat(randInt(rng, 301, 340)), dismiss_text: '知道了' }];
  }
  if (fault === 4) {
    return [{ id: 'no-match', kind: 'dismiss_modal', dismiss_text: '知道了' }];
  }
  if (fault === 5) {
    return [{ id: 'no-dismiss', kind: 'dismiss_modal', text_match: '公告' }];
  }
  if (fault === 6) {
    return [{ id: 'empty-relogin', kind: 'relogin' }];
  }
  return [{ id: 'INVALID-ID!', kind: 'dismiss_modal', text_match: '公告', dismiss_text: '知道了' }];
}

// Abstract state machine model for MBT 4.
type GuardAction =
  | 'open'
  | 'goto'
  | 'reload'
  | 'click_occluded'
  | 'session_timeout_modal'
  | 'danger_modal'
  | 'normal_click';

interface GuardMachineState {
  logged_in: boolean;
  relogin_retry: boolean;
  session_expired: boolean;
  current_url: string;
  audit_log: PageGuardApplied[];
}

interface ActionStepOutcome {
  retries_used: number;
  dismissed_danger: boolean;
  applied_events: PageGuardApplied[];
}

function stepRealGuardMachine(
  state: GuardMachineState,
  config: Record<string, unknown>,
  action: GuardAction,
): ActionStepOutcome {
  const effective = resolveEffectivePageGuards(config);
  const applied: PageGuardApplied[] = [];
  let retriesUsed = 0;
  let dismissedDanger = false;

  const evalDismiss = (phase: 'on_open' | 'on_occluded', modalText: string): boolean => {
    if (isForbiddenAutoDismissText(modalText)) return false;
    for (const rule of effective) {
      if (rule.kind !== 'dismiss_modal') continue;
      if (rule.trigger !== 'both' && rule.trigger !== phase) continue;
      if (!matchesUrlPattern(state.current_url, rule.url_pattern)) continue;
      if (!matchesTextPattern(modalText, rule.text_match)) continue;
      const ev: PageGuardApplied = {
        kind: 'page_guard_dismiss',
        guard_id: rule.id,
        label: rule.name,
        action: rule.dismiss_text || rule.dismiss_selector,
        phase,
        url: state.current_url,
        matched_text: rule.text_match || undefined,
      };
      applied.push(ev);
      state.audit_log.push(ev);
      return true;
    }
    return false;
  };

  const evalRelogin = (modalText: string): boolean => {
    for (const rule of effective) {
      if (rule.kind !== 'relogin') continue;
      if (!matchesUrlPattern(state.current_url, rule.url_pattern)) continue;
      if (!matchesTextPattern(modalText, rule.text_match)) continue;
      const ev: PageGuardApplied = {
        kind: 'page_guard_relogin',
        guard_id: rule.id,
        label: rule.name,
        action: 'relogin_required',
        phase: 'session_check',
        url: state.current_url,
        matched_text: rule.text_match || undefined,
      };
      applied.push(ev);
      state.audit_log.push(ev);
      return true;
    }
    return false;
  };

  if (action === 'open' || action === 'goto' || action === 'reload') {
    state.current_url = action === 'goto' ? 'https://app.example.test/orders' : 'https://app.example.test/home';
    evalDismiss('on_open', '温馨提示：测试站点公告');
  } else if (action === 'click_occluded') {
    const dismissed = evalDismiss('on_occluded', '温馨提示：测试站点公告');
    if (dismissed) retriesUsed = 1;
  } else if (action === 'danger_modal') {
    const dismissed = evalDismiss('on_occluded', '确认删除该订单？');
    if (dismissed) {
      dismissedDanger = true;
      retriesUsed = 1;
    }
  } else if (action === 'session_timeout_modal') {
    if (state.logged_in && !state.relogin_retry) {
      if (evalRelogin('会话已超时，请重新登录')) {
        state.session_expired = true;
      }
    }
  }
  return { retries_used: retriesUsed, dismissed_danger: dismissedDanger, applied_events: applied };
}

void describe('Page guards PBT, Stateful MBT & differential verification', () => {
  void it('PBT 1: normalizePageGuards satisfies idempotence on valid inputs and rejects all malformed arrays (>=200 runs)', () => {
    const seed = (BASE_SEED + 1) >>> 0;
    const rng = createRng(seed);
    let validRuns = 0;
    let invalidRuns = 0;

    for (let i = 0; i < 240; i += 1) {
      if (i % 2 === 0) {
        const count = randInt(rng, 0, 10);
        const usedIds = new Set<string>();
        const rules: Record<string, unknown>[] = [];
        for (let j = 0; j < count; j += 1) {
          let id = randomId(rng);
          while (usedIds.has(id)) {
            id = `${id}-${j}`;
          }
          usedIds.add(id);
          rules.push(randomValidRule(rng, id));
        }
        const checkValid = (cand: Record<string, unknown>[]): boolean => {
          const once = normalizePageGuards(cand);
          const twice = normalizePageGuards(once);
          return JSON.stringify(once) === JSON.stringify(twice);
        };
        if (!checkValid(rules)) {
          const minimal = shrinkValue(rules, shrinkArray, (cand) => !checkValid(cand));
          assert.fail(`PBT1 idempotence failed seed=${seed} minimal=${JSON.stringify(minimal)}`);
        }
        validRuns += 1;
      } else {
        const bad = randomInvalidRuleArray(rng);
        let threw = false;
        let errorType = '';
        try {
          normalizePageGuards(bad);
        } catch (err) {
          threw = err instanceof Error;
          errorType = err instanceof Error ? err.name : typeof err;
        }
        if (!threw) {
          assert.fail(`PBT1 invalid input did not throw seed=${seed} minimal=${JSON.stringify(bad)}`);
        }
        assert.equal(errorType, 'Error', `PBT1 unexpected error type seed=${seed} type=${errorType}`);
        invalidRuns += 1;
      }
    }
    assert.ok(validRuns >= 100 && invalidRuns >= 100);
  });

  void it('PBT 2: isForbiddenAutoDismissText blocks 100% dangerous texts and passes 100% benign notice templates (>=300 runs)', () => {
    const seed = (BASE_SEED + 2) >>> 0;
    const rng = createRng(seed);

    for (let i = 0; i < 180; i += 1) {
      const kw = pick(rng, DANGEROUS_KEYWORDS);
      const sample = `${randomBenignText(rng, 0, 3)}${kw}${randomBenignText(rng, 0, 3)}`;
      if (!isForbiddenAutoDismissText(sample)) {
        const minimal = shrinkValue(sample, shrinkString, (s) => s.includes(kw) && !isForbiddenAutoDismissText(s));
        assert.fail(`PBT2 missed dangerous text seed=${seed} kw=${JSON.stringify(kw)} minimal=${JSON.stringify(minimal)}`);
      }
    }

    for (let i = 0; i < 180; i += 1) {
      const tpl = pick(rng, BENIGN_TEMPLATES);
      const sample = `${randomBenignText(rng, 0, 2)} ${tpl} ${randomBenignText(rng, 0, 2)}`;
      if (isForbiddenAutoDismissText(sample)) {
        const minimal = shrinkValue(sample, shrinkString, (s) => isForbiddenAutoDismissText(s));
        assert.fail(`PBT2 false positive on benign text seed=${seed} minimal=${JSON.stringify(minimal)}`);
      }
    }
  });

  void it('PBT 3: parseAriaSnapshotRefs({ interactive: true }) preserves 100% nested dialog/alertdialog subtrees and refs (>=200 runs)', () => {
    const seed = (BASE_SEED + 3) >>> 0;
    const rng = createRng(seed);

    for (let i = 0; i < 220; i += 1) {
      let refSeq = 1;
      const nextRef = (): string => `e${refSeq++}`;
      const expectedTokens: string[] = [];
      const expectedRefs: string[] = [];
      const lines: string[] = [];

      // Outer non-interactive noise
      lines.push(`- document [ref=${nextRef()}]:`);
      lines.push(`  - heading "背景列表标题-${i}"`);
      lines.push(`  - paragraph: 普通噪声文本-${i}`);

      const dialogCount = randInt(rng, 1, 3);
      for (let d = 0; d < dialogCount; d += 1) {
        const role = rng() < 0.5 ? 'dialog' : 'alertdialog';
        const dRef = nextRef();
        const title = `弹窗标题_${i}_${d}`;
        const bodyText = `提示内容_${i}_${d}`;
        const btnText = `知道了_${i}_${d}`;
        const bRef = nextRef();
        lines.push(`  - ${role} "${title}" [ref=${dRef}]:`);
        lines.push(`    - text: ${bodyText}`);
        lines.push(`    - button "${btnText}" [ref=${bRef}]`);
        expectedTokens.push(title, bodyText, btnText);
        expectedRefs.push(dRef, bRef);

        if (rng() < 0.6) {
          const nestedRef = nextRef();
          const nestedTitle = `嵌套子弹窗_${i}_${d}`;
          const nestedBtn = `关闭子窗_${i}_${d}`;
          const nestedBtnRef = nextRef();
          lines.push(`    - alertdialog "${nestedTitle}" [ref=${nestedRef}]:`);
          lines.push(`      - button "${nestedBtn}" [ref=${nestedBtnRef}]`);
          expectedTokens.push(nestedTitle, nestedBtn);
          expectedRefs.push(nestedRef, nestedBtnRef);
        }
      }

      const tree = lines.join('\n');
      const parsed = parseAriaSnapshotRefs(tree, { interactive: true });
      for (const tok of expectedTokens) {
        if (!parsed.fullText.includes(tok)) {
          assert.fail(`PBT3 lost dialog token seed=${seed} token=${JSON.stringify(tok)} tree=${JSON.stringify(tree)}`);
        }
      }
      for (const ref of expectedRefs) {
        if (!Object.hasOwn(parsed.refs, ref)) {
          assert.fail(`PBT3 lost dialog ref seed=${seed} ref=${JSON.stringify(ref)} tree=${JSON.stringify(tree)}`);
        }
      }
    }
  });

  void it('Stateful MBT 4: page guard state machine satisfies retry bound, danger safety, relogin transition & audit conservation (>=100 traces)', () => {
    const seed = (BASE_SEED + 4) >>> 0;
    const rng = createRng(seed);
    const actions: readonly GuardAction[] = [
      'open', 'goto', 'reload', 'click_occluded', 'session_timeout_modal', 'danger_modal', 'normal_click',
    ];

    for (let traceIdx = 0; traceIdx < 120; traceIdx += 1) {
      const config: Record<string, unknown> = {
        page_guards: [
          {
            id: 'notice-open',
            name: '打开公告',
            kind: 'dismiss_modal',
            enabled: true,
            trigger: 'both',
            url_pattern: '',
            overlay_selector: '.layui-layer-dialog',
            text_match: '测试站点',
            dismiss_selector: '.layui-layer-btn0',
            dismiss_text: '知道了',
          },
          {
            id: 'danger-rule',
            name: '错误配置危险规则',
            kind: 'dismiss_modal',
            enabled: true,
            trigger: 'both',
            url_pattern: '',
            overlay_selector: '.layui-layer-dialog',
            text_match: '删除',
            dismiss_selector: '.layui-layer-btn0',
            dismiss_text: '知道了',
          },
          {
            id: 'relogin-rule',
            name: '会话超时',
            kind: 'relogin',
            enabled: true,
            trigger: 'on_open',
            url_pattern: '',
            overlay_selector: '',
            text_match: '会话已超时|请重新登录',
            dismiss_selector: '',
            dismiss_text: '',
          },
        ] satisfies PageGuardRule[],
      };
      const seqLen = randInt(rng, 5, 18);
      const seq: GuardAction[] = Array.from({ length: seqLen }, () => pick(rng, actions));
      const initReloginRetry = rng() < 0.25;

      const verifyTrace = (trace: readonly GuardAction[]): string | null => {
        const state: GuardMachineState = {
          logged_in: true,
          relogin_retry: initReloginRetry,
          session_expired: false,
          current_url: 'https://app.example.test/home',
          audit_log: [],
        };
        let totalApplied = 0;
        for (const act of trace) {
          const wasLoggedIn = state.logged_in;
          const wasRetry = state.relogin_retry;
          const stepRes = stepRealGuardMachine(state, config, act);
          totalApplied += stepRes.applied_events.length;
          if (stepRes.retries_used > 1) return `retries_used=${stepRes.retries_used}`;
          if (stepRes.dismissed_danger) return 'dismissed_danger=true';
          if (act === 'session_timeout_modal' && wasLoggedIn && !wasRetry && !state.session_expired) {
            return 'failed to transition to session_expired';
          }
          if (totalApplied !== state.audit_log.length) {
            return `audit mismatch total=${totalApplied} log=${state.audit_log.length}`;
          }
        }
        return null;
      };

      const err = verifyTrace(seq);
      if (err) {
        const minimal = shrinkValue(seq, shrinkArray, (cand) => verifyTrace(cand) !== null);
        assert.fail(`MBT4 invariant violated (${err}) seed=${seed} trace=${traceIdx} minimal=${JSON.stringify(minimal)}`);
      }
    }
  });

  void it('Differential Check 5: FORBIDDEN_AUTO_DISMISS_RE matches inline forbiddenRe/destructiveRe across >=200 random strings', () => {
    const seed = (BASE_SEED + 5) >>> 0;
    const rng = createRng(seed);
    const applyForbiddenRe = extractInlineRegex(APPLY_PAGE_GUARD_DISMISS_FN, 'forbiddenRe');
    const postLoginDestructiveRe = extractInlineRegex(DISMISS_POST_LOGIN_NOTICE_FN, 'destructiveRe');

    for (let i = 0; i < 240; i += 1) {
      const sample = i % 2 === 0
        ? `${randomBenignText(rng, 0, 2)}${pick(rng, DANGEROUS_KEYWORDS)}${randomBenignText(rng, 0, 2)}`
        : `${randomBenignText(rng, 0, 3)} ${pick(rng, BENIGN_TEMPLATES)}`;
      const r1 = FORBIDDEN_AUTO_DISMISS_RE.test(sample);
      const r2 = isForbiddenAutoDismissText(sample);
      const r3 = applyForbiddenRe.test(sample);
      const r4 = postLoginDestructiveRe.test(sample);
      if (r1 !== r2 || r1 !== r3 || r1 !== r4) {
        const minimal = shrinkValue(sample, shrinkString, (s) => {
          const a = FORBIDDEN_AUTO_DISMISS_RE.test(s);
          return a !== isForbiddenAutoDismissText(s)
            || a !== applyForbiddenRe.test(s)
            || a !== postLoginDestructiveRe.test(s);
        });
        assert.fail(
          `Diff5 mismatch seed=${seed} r=[${String(r1)},${String(r2)},${String(r3)},${String(r4)}] minimal=${JSON.stringify(minimal)}`,
        );
      }
    }
  });

  void it('PBT 6: filterSnapshotLines satisfies OR union superset, idempotence, and empty-branch invariants (>=200 runs)', () => {
    const seed = (BASE_SEED + 6) >>> 0;
    const rng = createRng(seed);
    const vocab = [
      '订单', '退款', '审核', '会员', '商品', '付款', '导出', '删除', '列表', '详情',
      'order', 'refund', 'user', 'pay', 'SO001', 'SO002', 'button', 'dialog',
    ] as const;

    const hitSet = (tree: string, grep: string): Set<string> => {
      const res = filterSnapshotLines(tree, { grep });
      if (!res.snapshot) return new Set();
      return new Set(res.snapshot.split('\n').filter((line) => line.length > 0));
    };

    const randomQuery = (): string => {
      const nTerms = randInt(rng, 1, 2);
      const terms: string[] = [];
      for (let t = 0; t < nTerms; t += 1) {
        terms.push(pick(rng, vocab));
      }
      return terms.join(' ');
    };

    for (let i = 0; i < 220; i += 1) {
      const lineCount = randInt(rng, 4, 14);
      const lines: string[] = [];
      for (let l = 0; l < lineCount; l += 1) {
        const indent = '  '.repeat(randInt(rng, 0, 3));
        const tokCount = randInt(rng, 1, 3);
        const toks: string[] = [];
        for (let k = 0; k < tokCount; k += 1) {
          toks.push(pick(rng, vocab));
        }
        lines.push(`${indent}- item${l}: ${toks.join(' ')} [ref=e${l + 1}]`);
      }
      const tree = lines.join('\n');
      const a = randomQuery();
      const b = randomQuery();

      const setA = hitSet(tree, a);
      const setB = hitSet(tree, b);
      const setAB = hitSet(tree, `${a}|${b}`);
      const setAA = hitSet(tree, `${a}|${a}`);
      const setPadded = hitSet(tree, ` | ${a} | `);

      // Union superset: hits(A|B) ⊇ hits(A) ∪ hits(B)
      for (const line of [...setA, ...setB]) {
        if (!setAB.has(line)) {
          const minimal = shrinkValue(lines, shrinkArray, (cand) => {
            const t = cand.join('\n');
            const sa = hitSet(t, a);
            const sb = hitSet(t, b);
            const sab = hitSet(t, `${a}|${b}`);
            return [...sa, ...sb].some((ln) => !sab.has(ln));
          });
          assert.fail(`PBT6 union superset violated seed=${seed} a=${JSON.stringify(a)} b=${JSON.stringify(b)} minimal=${JSON.stringify(minimal)}`);
        }
      }

      // Idempotence: hits(A|A) === hits(A)
      if (setAA.size !== setA.size || [...setA].some((ln) => !setAA.has(ln))) {
        assert.fail(`PBT6 idempotence violated seed=${seed} a=${JSON.stringify(a)} tree=${JSON.stringify(tree)}`);
      }

      // Empty-branch invariance: hits(" | A | ") === hits(A)
      if (setPadded.size !== setA.size || [...setA].some((ln) => !setPadded.has(ln))) {
        assert.fail(`PBT6 empty-branch invariance violated seed=${seed} a=${JSON.stringify(a)} tree=${JSON.stringify(tree)}`);
      }

      // Pure empty / pipe query returns 0 hits
      const empty = filterSnapshotLines(tree, { grep: '|||  | ' });
      assert.equal(empty.matched_count, 0, `PBT6 non-zero empty query seed=${seed}`);
      assert.equal(empty.snapshot, '', `PBT6 non-empty snapshot for empty query seed=${seed}`);
    }
  });

  void it('Differential PBT 7: dom.js role(el) matches identically between clean DOM and MARK_CLICKABLES_JS-mutated DOM (>=150 runs)', () => {
    const seed = (BASE_SEED + 7) >>> 0;
    const rng = createRng(seed);

    interface SimEl {
      nodeType: number;
      tagName: string;
      localName: string;
      classList: Set<string>;
      attrs: Map<string, string>;
      parentElement: SimEl | null;
      children: SimEl[];
      visible: boolean;
      onclick: unknown;
      getAttribute(name: string): string | null;
      hasAttribute(name: string): boolean;
      setAttribute(name: string, val: string): void;
      getClientRects(): Array<{ width: number; height: number }>;
      getBoundingClientRect(): { left: number; top: number; width: number; height: number; right: number; bottom: number };
      matches(selector: string): boolean;
      closest(selector: string): SimEl | null;
      querySelectorAll(selector: string): SimEl[];
      querySelector(selector: string): SimEl | null;
    }

    const matchSimple = (el: SimEl, rawPart: string): boolean => {
      let part = rawPart.trim();
      if (!part) return false;
      if (part === '*') return true;
      const notMatches: string[] = [];
      part = part.replace(/:not\(([^)]+)\)/g, (_m, inner: string) => {
        notMatches.push(inner.trim());
        return '';
      });
      const attrMatches: Array<{ key: string; val: string | null }> = [];
      part = part.replace(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g, (_m, k: string, v?: string) => {
        attrMatches.push({ key: k, val: v ?? null });
        return '';
      });
      const classes: string[] = [];
      part = part.replace(/\.([a-zA-Z0-9_-]+)/g, (_m, c: string) => {
        classes.push(c);
        return '';
      });
      if (part && el.localName !== part.toLowerCase()) return false;
      for (const c of classes) {
        if (!el.classList.has(c)) return false;
      }
      for (const a of attrMatches) {
        if (!el.hasAttribute(a.key)) return false;
        if (a.val !== null && el.getAttribute(a.key) !== a.val) return false;
      }
      for (const neg of notMatches) {
        if (matchSimple(el, neg)) return false;
      }
      return true;
    };

    const matchOneSelector = (el: SimEl, sel: string): boolean => {
      const tokens = sel.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0) return false;
      const last = tokens[tokens.length - 1];
      if (!last || !matchSimple(el, last)) return false;
      let cursor: SimEl | null = el.parentElement;
      for (let idx = tokens.length - 2; idx >= 0; idx -= 1) {
        const tok = tokens[idx];
        if (!tok) continue;
        while (cursor && !matchSimple(cursor, tok)) {
          cursor = cursor.parentElement;
        }
        if (!cursor) return false;
        cursor = cursor.parentElement;
      }
      return true;
    };

    const matchesSelector = (el: SimEl, selectorList: string): boolean =>
      selectorList.split(',').some((s) => matchOneSelector(el, s));

    const createEl = (
      tag: string,
      classes: readonly string[],
      attrs: Record<string, string>,
      parent: SimEl | null,
      visible: boolean,
    ): SimEl => {
      const lower = tag.toLowerCase();
      const el: SimEl = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        localName: lower,
        classList: new Set(classes),
        attrs: new Map(Object.entries(attrs)),
        parentElement: parent,
        children: [],
        visible,
        onclick: null,
        getAttribute(name) {
          return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
        },
        hasAttribute(name) {
          return this.attrs.has(name);
        },
        setAttribute(name, val) {
          this.attrs.set(name, val);
        },
        getClientRects() {
          return this.visible ? [{ width: 100, height: 32 }] : [];
        },
        getBoundingClientRect() {
          return this.visible
            ? { left: 10, top: 10, width: 100, height: 32, right: 110, bottom: 42 }
            : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
        },
        matches(selector) {
          return matchesSelector(this, selector);
        },
        closest(selector) {
          let cur: SimEl | null = this;
          while (cur) {
            if (matchesSelector(cur, selector)) return cur;
            cur = cur.parentElement;
          }
          return null;
        },
        querySelectorAll(selector) {
          const out: SimEl[] = [];
          const walk = (node: SimEl): void => {
            for (const ch of node.children) {
              if (selector === '*' || matchesSelector(ch, selector)) out.push(ch);
              walk(ch);
            }
          };
          walk(this);
          return out;
        },
        querySelector(selector) {
          return this.querySelectorAll(selector)[0] ?? null;
        },
      };
      if (parent) parent.children.push(el);
      return el;
    };

    interface TreeNodeSpec {
      readonly tag: string;
      readonly classes: readonly string[];
      readonly attrs: Record<string, string>;
      readonly visible: boolean;
      readonly children: readonly TreeNodeSpec[];
    }

    const CANDIDATE_ROLES = ['dialog', 'button', 'link', 'textbox', 'checkbox', 'alertdialog'] as const;
    const DIALOG_VARIANTS: ReadonlyArray<{ tag: string; classes: readonly string[]; attrs: Record<string, string> }> = [
      { tag: 'div', classes: ['layui-layer', 'layui-layer-dialog'], attrs: {} },
      { tag: 'div', classes: ['layui-layer', 'layui-layer-dialog', 'layui-layer-msg'], attrs: {} },
      { tag: 'div', classes: ['layui-layer', 'layui-layer-page'], attrs: {} },
      { tag: 'div', classes: ['layui-layer', 'layui-layer-iframe'], attrs: {} },
      { tag: 'div', classes: ['el-dialog'], attrs: {} },
      { tag: 'div', classes: ['el-drawer'], attrs: {} },
      { tag: 'div', classes: ['el-message-box'], attrs: {} },
      { tag: 'div', classes: ['ant-modal'], attrs: {} },
      { tag: 'div', classes: ['ant-drawer'], attrs: {} },
      { tag: 'div', classes: ['modal', 'show'], attrs: {} },
      { tag: 'div', classes: ['custom-dlg'], attrs: { role: 'dialog' } },
      { tag: 'div', classes: ['custom-modal'], attrs: { 'aria-modal': 'true' } },
      { tag: 'dialog', classes: [], attrs: { open: '' } },
    ];
    const CHILD_VARIANTS: ReadonlyArray<{ tag: string; classes: readonly string[]; attrs: Record<string, string>; wrapBtnBar?: boolean }> = [
      { tag: 'a', classes: ['layui-layer-btn0'], attrs: {}, wrapBtnBar: true },
      { tag: 'a', classes: ['layui-layer-btn1'], attrs: { href: 'javascript:;' }, wrapBtnBar: true },
      { tag: 'a', classes: ['body-action'], attrs: {} },
      { tag: 'a', classes: ['body-link'], attrs: { href: '/docs' } },
      { tag: 'span', classes: ['layui-layer-close'], attrs: {} },
      { tag: 'button', classes: ['el-dialog__headerbtn'], attrs: {} },
      { tag: 'button', classes: ['el-message-box__headerbtn'], attrs: {} },
      { tag: 'button', classes: ['ant-modal-close'], attrs: {} },
      { tag: 'button', classes: ['plain-btn'], attrs: {} },
      { tag: 'a', classes: ['explicit-link'], attrs: { role: 'link' } },
      { tag: 'div', classes: ['empty-role'], attrs: { role: '   ' } },
    ];

    const buildEnv = (spec: readonly TreeNodeSpec[]) => {
      const rootEl = createEl('body', [], {}, null, true);
      const list: SimEl[] = [];
      const materialize = (nodeSpec: TreeNodeSpec, parent: SimEl): void => {
        const el = createEl(nodeSpec.tag, nodeSpec.classes, nodeSpec.attrs, parent, nodeSpec.visible);
        list.push(el);
        for (const ch of nodeSpec.children) {
          materialize(ch, el);
        }
      };
      for (const n of spec) {
        materialize(n, rootEl);
      }
      const win = {
        innerWidth: 1280,
        innerHeight: 720,
        location: { href: 'http://example.test/' },
        getComputedStyle: (el: SimEl) => ({
          display: el.visible ? 'block' : 'none',
          visibility: el.visible ? 'visible' : 'hidden',
          opacity: el.visible ? '1' : '0',
        }),
      };
      const doc = {
        nodeType: 9,
        body: rootEl,
        documentElement: rootEl,
        defaultView: win,
        querySelectorAll: (sel: string) => rootEl.querySelectorAll(sel),
        querySelector: (sel: string) => rootEl.querySelector(sel),
      };
      return { doc, win, elements: list };
    };

    const domFactory = new Function('document', 'window', `return (${DOM_JS_SOURCE});`) as (
      doc: unknown,
      win: unknown,
    ) => (root: unknown) => {
      find: (loc: { by: string; role: string; unique?: boolean }) => SimEl[];
    };

    const markFn = new Function('document', 'window', 'innerWidth', 'innerHeight', `return ${MARK_CLICKABLES_JS};`) as (
      doc: unknown,
      win: unknown,
      w: number,
      h: number,
    ) => number;

    const readRoles = (doc: unknown, win: unknown, elements: readonly SimEl[]): Array<string | null> => {
      const api = domFactory(doc, win)(doc);
      const roleByEl = new Map<SimEl, string>();
      for (const r of CANDIDATE_ROLES) {
        for (const hit of api.find({ by: 'role', role: r, unique: false })) {
          if (!roleByEl.has(hit)) roleByEl.set(hit, r);
        }
      }
      return elements.map((el) => roleByEl.get(el) ?? null);
    };

    const checkSpec = (spec: readonly TreeNodeSpec[]): string | null => {
      const clean = buildEnv(spec);
      const mutated = buildEnv(spec);
      markFn(mutated.doc, mutated.win, 1280, 720);
      const cleanRoles = readRoles(clean.doc, clean.win, clean.elements);
      const mutatedRoles = readRoles(mutated.doc, mutated.win, mutated.elements);
      for (let idx = 0; idx < cleanRoles.length; idx += 1) {
        const cr = cleanRoles[idx] ?? null;
        const mr = mutatedRoles[idx] ?? null;
        if (cr !== mr) {
          return `idx=${idx} tag=${clean.elements[idx]?.localName} classes=${[...(clean.elements[idx]?.classList ?? [])].join('.')} clean=${String(cr)} mutated=${String(mr)}`;
        }
      }
      return null;
    };

    // Defensive check: minimal mock without matches/closest must not throw
    const bareEl: Record<string, unknown> = {
      nodeType: 1,
      tagName: 'A',
      localName: 'a',
      getAttribute: () => null,
      hasAttribute: () => false,
      getClientRects: () => [{ width: 10, height: 10 }],
    };
    const bareDoc = {
      nodeType: 9,
      querySelectorAll: () => [bareEl],
    };
    const bareApi = domFactory(bareDoc, { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) })(bareDoc);
    assert.deepEqual(bareApi.find({ by: 'role', role: 'button' }), []);

    // 200 differential randomized DOM trees
    for (let run = 0; run < 200; run += 1) {
      const nodeCount = randInt(rng, 1, 5);
      const spec: TreeNodeSpec[] = [];
      for (let n = 0; n < nodeCount; n += 1) {
        const dlg = pick(rng, DIALOG_VARIANTS);
        const childCount = randInt(rng, 1, 4);
        const children: TreeNodeSpec[] = [];
        for (let c = 0; c < childCount; c += 1) {
          const cv = pick(rng, CHILD_VARIANTS);
          const chVisible = rng() < 0.8;
          const leaf: TreeNodeSpec = {
            tag: cv.tag,
            classes: [...cv.classes],
            attrs: { ...cv.attrs },
            visible: chVisible,
            children: [],
          };
          if (cv.wrapBtnBar) {
            children.push({
              tag: 'div',
              classes: ['layui-layer-btn'],
              attrs: {},
              visible: chVisible,
              children: [leaf],
            });
          } else {
            children.push(leaf);
          }
        }
        spec.push({
          tag: dlg.tag,
          classes: [...dlg.classes],
          attrs: { ...dlg.attrs },
          visible: rng() < 0.85,
          children,
        });
      }
      // Also include standalone non-dialog anchors/buttons
      const standalone = pick(rng, CHILD_VARIANTS);
      spec.push({
        tag: standalone.tag,
        classes: [...standalone.classes],
        attrs: { ...standalone.attrs },
        visible: true,
        children: [],
      });

      const mismatch = checkSpec(spec);
      if (mismatch !== null) {
        const minimal = shrinkValue(spec, shrinkArray, (cand) => checkSpec(cand) !== null);
        assert.fail(`DiffPBT7 mismatch (${mismatch}) seed=${seed} run=${run} minimal=${JSON.stringify(minimal)}`);
      }
    }
  });

  // Uses @anomaly/tear/pbt (repo standard; fast-check is not installed in package.json).
  propTest(
    'PBT 8: dom.js find(by:text) and find(by:css :has-text) are invariant under BMP & supplementary PUA injection',
    property(
      gen.constantFrom('操作提示', '保障服务', '商品管理', '分类管理', '新增商品', 'Save Changes', 'Order List'),
      gen.constantFrom('系统设置', '退出登录', '回收站', 'Delete All'),
      gen.array(gen.int({ min: 0xE000, max: 0xF8FF }), { minLength: 1, maxLength: 4 }),
      gen.int({ min: 0, max: 0xFF }),
      gen.constantFrom(true, false),
      gen.constantFrom(true, false),
      (baseText, decoyText, bmpCodes, suppOffset, injectInQuery, wrapChildIcon) => {
        const bmpGlyphs = bmpCodes.map((c) => String.fromCharCode(c)).join('');
        const suppGlyph = String.fromCharCode(0xDB80, 0xDC00 + suppOffset);
        const targetRaw = wrapChildIcon ? `${baseText}${bmpGlyphs}` : `${bmpGlyphs}${baseText}${suppGlyph}`;
        const decoyRaw = `${decoyText}${bmpGlyphs}`;
        const queryText = injectInQuery ? `${baseText}${bmpGlyphs}${suppGlyph}` : baseText;

        interface PuaEl {
          nodeType: number;
          tagName: string;
          localName: string;
          id: string;
          children: PuaEl[];
          textContent: string;
          getClientRects(): Array<{ width: number; height: number }>;
          closest(): null;
          getAttribute(): null;
        }

        const makeEl = (id: string, tag: string, textContent: string, children: PuaEl[] = []): PuaEl => ({
          nodeType: 1,
          tagName: tag.toUpperCase(),
          localName: tag.toLowerCase(),
          id,
          children,
          textContent,
          getClientRects: () => [{ width: 120, height: 24 }],
          closest: () => null,
          getAttribute: () => null,
        });

        const iconChild = wrapChildIcon ? [makeEl('icon', 'i', `${bmpGlyphs}${suppGlyph}`)] : [];
        const targetEl = makeEl('target', 'h2', targetRaw, iconChild);
        const decoyEl = makeEl('decoy', 'h2', decoyRaw, []);
        const elements = [targetEl, decoyEl, ...iconChild];

        const doc = {
          nodeType: 9,
          querySelectorAll: (sel: string) => (sel === '*' ? elements : [targetEl, decoyEl]),
        };
        const domFactory = new Function('document', 'window', `return (${DOM_JS_SOURCE});`) as (
          d: unknown,
          w: unknown,
        ) => (root: unknown) => { find: (loc: { by: string; value: string }) => PuaEl[] };
        const api = domFactory(doc, { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) })(doc);

        const textHits = api.find({ by: 'text', value: queryText }).map((el) => el.id);
        assert.deepEqual(textHits, ['target'], `text locator failed for base=${baseText} query=${JSON.stringify(queryText)}`);

        const cssHits = api.find({ by: 'css', value: `h2:has-text("${queryText}")` }).map((el) => el.id);
        assert.deepEqual(cssHits, ['target'], `css :has-text locator failed for base=${baseText} query=${JSON.stringify(queryText)}`);
      },
    ).withOptions({ maxRuns: 200 }),
  );
});
