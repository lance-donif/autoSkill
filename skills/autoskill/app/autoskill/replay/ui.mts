// Engine-independent UI replay: one step loop, async drivers, and Shopify action-expectation contract.
import { mkdirSync } from 'node:fs';
import { basename, join, parse as parsePath } from 'node:path';
import { headed } from '../browser-config.mts';
import { sleepMs } from '../core/async.mts';
import {
  collectAncestorEntryChain,
  countDownstreamAnchoredCases,
  type EntryAction,
} from '../inventory/state-tree.mts';
import { workspace } from '../paths.mts';
import {
  ACTION_FAILURE_CATEGORIES,
  captureBeforeAction,
  createContractTracker,
  summarizeFlowEvidence,
  verifyPostActionAndBuildEvidence,
} from './action-contract.mts';
import { turnStates } from './ai-turn.mts';
import { resolveEffectivePageGuards, type PageGuardApplied } from '../page-guards.mts';
import * as ir from './ir.mts';
import {
  applyEnsureReady,
  classify,
  DISMISS_POST_LOGIN_NOTICE_FN,
  dismissPostEnterActions,
  dismissPostLoginModals,
  entryActive,
  extractFlowModalSkipHints,
  perform,
  prepareEntryAndEnter,
} from './ui-actions.mts';
import {
  _prepare_assertion,
  check,
  evaluate,
  navigate,
} from './ui-assertions.mts';
import {
  _recorded_field,
  _require_resolved,
  _same,
  ASSERTION,
  BLOCKED_ORIGIN,
  checkCancel,
  chooseLocator,
  ENTRY_NOT_FOUND,
  ENVIRONMENT,
  LOCATOR,
  MISSING_VARIABLE,
  parseTargetLocator,
  POLL,
  PRIMARY_GRACE,
  SECRET,
  StepError,
  stepErrorCategory,
  stripRuntimeLocatorFields,
  TARGET_AMBIGUOUS,
  TARGET_NOT_ACTIONABLE,
  TARGET_OCCLUDED,
  TIMEOUT,
  WATCH_PAUSE,
} from './ui-locator.mts';
import type {
  FlowOptions,
  UiAssertionRow,
  UiAutomation,
  UiCase,
  UiConfig,
  UiDriver,
  UiHealRecord,
  UiKbApplied,
  UiKbContext,
  UiLocator,
  UiOutcome,
  UiSetupReceipt,
  UiSetupStage,
  UiStep,
  UiStepRow,
} from './ui-locator.mts';

export {
  _prepare_assertion,
  _recorded_field,
  _require_resolved,
  _same,
  ASSERTION,
  BLOCKED_ORIGIN,
  check,
  checkCancel,
  chooseLocator,
  classify,
  DISMISS_POST_LOGIN_NOTICE_FN,
  dismissPostEnterActions,
  dismissPostLoginModals,
  ENTRY_NOT_FOUND,
  entryActive,
  ENVIRONMENT,
  evaluate,
  extractFlowModalSkipHints,
  LOCATOR,
  MISSING_VARIABLE,
  navigate,
  parseTargetLocator,
  perform,
  POLL,
  PRIMARY_GRACE,
  SECRET,
  StepError,
  TARGET_AMBIGUOUS,
  TARGET_NOT_ACTIONABLE,
  TARGET_OCCLUDED,
  TIMEOUT,
  WATCH_PAUSE,
};

async function takeScreenshot(driver: UiDriver, folder: string, file: string, outcome: UiOutcome): Promise<boolean> {
  try {
    mkdirSync(String(folder), { recursive: true });
    await driver.screenshot(join(String(folder), file));
  } catch (error) {
    if (!outcome.screenshot_warnings) outcome.screenshot_warnings = [];
    outcome.screenshot_warnings.push({
      path: file,
      operation: 'capture',
      error: error instanceof Error ? error.name : 'Error',
    });
    return false;
  }
  outcome.screenshots.push(file);
  return true;
}

async function failureEvidence(
  driver: UiDriver,
  result: UiAssertionRow,
  folder: string,
  name: string,
  index: number,
  outcome: UiOutcome,
): Promise<void> {
  if (result.passed) return;
  const stem = parsePath(basename(String(name))).name;
  const file = `${stem}-check-${index}.png`;
  if (await takeScreenshot(driver, folder, file, outcome)) {
    result.screenshot = file;
  }
}

export async function runSetup(
  driver: UiDriver,
  stages: readonly UiSetupStage[],
  config: UiConfig,
  evidenceDir: string,
  screenshotName: string,
  { keepFirst = false, postEnterActions = null }: { keepFirst?: boolean; postEnterActions?: UiStep[] | null } = {},
): Promise<UiSetupReceipt[]> {
  const receipts: UiSetupReceipt[] = [];
  const stem = parsePath(basename(String(screenshotName))).name;
  for (let index = 0; index < stages.length; index += 1) {
    const stage = stages[index];
    if (!stage) continue;
    const name = `${stem}-setup-${index + 1}.png`;
    const result = await _runFlow(driver, stage.automation, config, evidenceDir, name, {
      keepPage: index > 0 || keepFirst,
      stopOnFailedCheck: true,
      ...(index === 0 && postEnterActions?.length ? { postEnterActions } : {}),
    });
    const receipt: UiSetupReceipt = {
      case_id: stage.case_id,
      revision: stage.revision,
      content_hash: stage.content_hash,
      status: result.status,
      reason: result.reason,
      steps: result.steps ?? [],
      assertions: result.assertions ?? [],
      screenshots: result.screenshots,
      duration_ms: result.duration_ms ?? 0,
      ...(stage.node_id ? { node_id: stage.node_id } : {}),
      ...(stage.node_label ? { node_label: stage.node_label } : {}),
    };
    if (result.screenshot_warnings) receipt.screenshot_warnings = result.screenshot_warnings;
    if (result.healing_actions?.length) {
      receipt.healing_actions = result.healing_actions.map((h) => ({ ...h, setup_case_id: stage.case_id }));
    }
    receipts.push(receipt);
    if (receipt.status !== 'Pass') break;
  }
  return receipts;
}

export async function _runFlow(
  driver: UiDriver,
  automation: UiAutomation | null | undefined,
  config: UiConfig,
  evidenceDir: string,
  screenshotName: string,
  {
    keepPage = false,
    stopOnFailedCheck = false,
    entry = null,
    postEnterActions = null,
    projectId = null,
    lookupRuntimeRules = null,
    skipPrefixCount = 0,
    autoDismissLoginModal = false,
    skipModalFlow = null,
  }: FlowOptions = {},
): Promise<UiOutcome> {
  const timeout = Number(config.timeout_seconds ?? 20);
  const allowed = [...(config.allowed_origins ?? [])];
  const baseUrl = config.base_url ?? '';
  const rebase = ir.rebase_origins(config);
  const effectiveProjectId = String(projectId || config?.project_id || config?._project_id || driver?.projectId || '').trim();
  const steps: UiStepRow[] = [];
  const assertions: UiAssertionRow[] = [];
  const actionEvidenceList: Array<Record<string, unknown>> = [];
  const locatorHeals: UiHealRecord[] = [];
  const kbAppliedAll: UiKbApplied[] = [];
  const guardsApplied: PageGuardApplied[] = [];
  const hasPageGuards = resolveEffectivePageGuards(config).length > 0;
  const outcome: UiOutcome = { status: 'Blocked', actual: '', reason: '', category: '', fallbacks: 0, screenshots: [] };
  const started = performance.now();
  let acted = false;
  let captureShot = false;

  try {
    checkCancel(driver);
    ir.validate(automation as unknown as Parameters<typeof ir.validate>[0]);
    if (keepPage && skipPrefixCount <= 0 && typeof driver.exitFrame === 'function') await driver.exitFrame('top');
    const startUrl = String(ir.absolute_url(
      String(_require_resolved(ir.expand(automation?.start_url as Parameters<typeof ir.expand>[0]))),
      baseUrl,
      rebase as unknown as Parameters<typeof ir.absolute_url>[2],
    ));
    captureShot = Boolean(!stopOnFailedCheck && entryActive(entry));
    await prepareEntryAndEnter(driver, startUrl, config, steps, timeout, {
      keepPage,
      stopOnFailedCheck,
      entry,
      postEnterActions,
      autoDismissLoginModal,
      skipModalFlow: skipModalFlow ?? automation ?? null,
      guardsApplied,
    });
    acted = true;

    turnStates.delete((driver.page ?? driver) as object);
    const tracker = createContractTracker(
      driver as unknown as Parameters<typeof createContractTracker>[0],
      automation as unknown as Parameters<typeof createContractTracker>[1],
    );
    const actionList = automation?.actions ?? [];
    const startActionIdx = keepPage && Number.isInteger(skipPrefixCount) && skipPrefixCount > 0
      ? Math.min(skipPrefixCount, actionList.length)
      : 0;
    for (let pIdx = 0; pIdx < startActionIdx; pIdx += 1) {
      const pStep = actionList[pIdx];
      steps.push({
        index: steps.length,
        action_index: pIdx,
        text: `复用前缀：${ir.describe(pStep ?? {})}`,
        status: 'done',
        ms: 0,
        prefix_reused: true,
      });
      if (!Object.hasOwn(pStep ?? {}, 'assertion')) {
        actionEvidenceList.push({
          action_index: pIdx,
          action: pStep?.action || '',
          verified: true,
          prefix_reused: true,
          duration_ms: 0,
        });
      }
    }
    for (let actionIdx = startActionIdx; actionIdx < actionList.length; actionIdx += 1) {
      const step = actionList[actionIdx];
      if (!step) continue;
      checkCancel(driver);
      const row: UiStepRow = { index: steps.length, action_index: actionIdx, text: String(ir.describe(step)), status: 'running', ms: 0 };
      steps.push(row);
      const clock = performance.now();
      try {
        if (Object.hasOwn(step, 'assertion')) {
          const result = await check(driver, step, timeout, tracker);
          assertions.push(result);
          if (result.passed && result.healed_locator) {
            const firstLoc = (ir.locators(step) as UiLocator[])[0];
            locatorHeals.push({
              kind: 'locator_healed',
              scope: 'action',
              step_index: actionIdx,
              selected_index: result.selected_locator_index ?? 1,
              ...(firstLoc ? { failed_primary: stripRuntimeLocatorFields(firstLoc) } : {}),
              promoted_locator: result.healed_locator,
              description: `断言定位器自愈：已切换至 ${ir.describe_locator(result.healed_locator)}`,
            });
          }
          await failureEvidence(driver, result, evidenceDir, screenshotName, assertions.length, outcome);
          outcome.fallbacks += result.fallback ? 1 : 0;
          row.status = result.skipped ? 'skipped' : (result.passed ? 'done' : 'failed');
          row.check = true;
          if (stopOnFailedCheck && result.skipped) throw new StepError('verification_incomplete', String(result.actual));
          if (stopOnFailedCheck && !result.passed) {
            throw new StepError(ASSERTION, `前置用例断言未通过：${result.name}`);
          }
          continue;
        }
        const beforeSnap = await captureBeforeAction(
          driver as unknown as Parameters<typeof captureBeforeAction>[0],
          step as unknown as Parameters<typeof captureBeforeAction>[1],
          tracker,
        );
        const scope = typeof driver.actionScope === 'function' ? driver.actionScope(step) : null;

        const stepHeals: UiHealRecord[] = [];
        const stepKbApplied: UiKbApplied[] = [];
        const kbContext: UiKbContext | null = effectiveProjectId || lookupRuntimeRules || hasPageGuards
          ? { projectId: effectiveProjectId, lookupRuntimeRules, applied: stepKbApplied, config, guardsApplied }
          : null;
        try {
          let didFallback = false;
          try {
            didFallback = await perform(driver, step, baseUrl, allowed, timeout, rebase, stepHeals, kbContext);
          } catch (firstErr) {
            if (actionIdx === 0 && autoDismissLoginModal && firstErr instanceof StepError && stepErrorCategory(firstErr) === TARGET_OCCLUDED) {
              const dismissed = await dismissPostLoginModals(driver, { skipFlow: { actions: [step] } });
              if (dismissed > 0) {
                stepHeals.length = 0;
                didFallback = await perform(driver, step, baseUrl, allowed, timeout, rebase, stepHeals, kbContext);
              } else {
                throw firstErr;
              }
            } else {
              throw firstErr;
            }
          }
          if (didFallback) {
            row.fallback = true;
            outcome.fallbacks += 1;
            for (const heal of stepHeals) {
              locatorHeals.push({ ...heal, step_index: actionIdx });
            }
          }
        } catch (err) {
          if (!scope?.canSwallow?.(err)) throw err;
        } finally {
          if (stepKbApplied.length) {
            row.kb_applied = stepKbApplied.length === 1 && stepKbApplied[0] ? stepKbApplied[0] : stepKbApplied;
            kbAppliedAll.push(...stepKbApplied);
          }
        }
        checkCancel(driver);
        if (step.tabs) {
          const change: Record<string, unknown> = {
            ...step.tabs,
            opened: (step.tabs.opened ?? []).map((item) => (
              item.url
                ? {
                  ...item,
                  url: ir.absolute_url(
                    String(_require_resolved(ir.expand(item.url as Parameters<typeof ir.expand>[0]))),
                    baseUrl,
                    rebase as unknown as Parameters<typeof ir.absolute_url>[2],
                  ),
                }
                : item
            )),
          };
          await driver.syncTabs(change, Number(config.page_load_seconds ?? 90));
        }
        ir.check_origin(await driver.url(), allowed);
        const evidence = (await verifyPostActionAndBuildEvidence(
          driver as unknown as Parameters<typeof verifyPostActionAndBuildEvidence>[0],
          step as unknown as Parameters<typeof verifyPostActionAndBuildEvidence>[1],
          actionIdx,
          beforeSnap,
          tracker,
          timeout,
          () => checkCancel(driver),
          clock,
        )) as unknown as Record<string, unknown>;
        row.before = evidence.before;
        row.after = evidence.after;
        row.verified = evidence.verified;
        row.duration_ms = evidence.duration_ms as number | undefined;
        row.network_receipt = evidence.network_receipt;
        if (evidence.expect_result) row.expect_result = evidence.expect_result;
        actionEvidenceList.push(evidence);
        row.status = 'done';
      } finally {
        if (step.action === 'wait_ai_idle' && driver.lastWait) row.wait = driver.lastWait;
        row.ms = Math.round(performance.now() - clock);
        if (headed()) {
          await sleepMs(WATCH_PAUSE * 1000);
        }
      }
    }

    const topAssertions = automation?.assertions ?? [];
    for (let assertIdx = 0; assertIdx < topAssertions.length; assertIdx += 1) {
      const step = topAssertions[assertIdx];
      if (!step) continue;
      const result = await check(driver, step, timeout, tracker);
      outcome.fallbacks += result.fallback ? 1 : 0;
      if (result.passed && result.healed_locator) {
        const firstLoc = (ir.locators(step) as UiLocator[])[0];
        locatorHeals.push({
          kind: 'locator_healed',
          scope: 'assertion',
          step_index: assertIdx,
          selected_index: result.selected_locator_index ?? 1,
          ...(firstLoc ? { failed_primary: stripRuntimeLocatorFields(firstLoc) } : {}),
          promoted_locator: result.healed_locator,
          description: `断言定位器自愈：已切换至 ${ir.describe_locator(result.healed_locator)}`,
        });
      }
      assertions.push(result);
      await failureEvidence(driver, result, evidenceDir, screenshotName, assertions.length, outcome);
    }

    const failed = assertions.filter((a) => !a.skipped && !a.passed);
    const skipped = assertions.filter((a) => a.skipped);
    if (failed.length) {
      outcome.status = 'Fail';
      outcome.category = ASSERTION;
      outcome.actual = '页面结果与预期不一致';
      outcome.reason = failed.map((a) => `${a.name}（实际：${a.actual}）`).join('；').slice(0, 500);
    } else if (skipped.length) {
      outcome.status = 'Blocked';
      outcome.category = 'verification_incomplete';
      outcome.actual = '有业务断言未验证';
      outcome.reason = skipped.map((a) => `${a.name}（${a.actual}）`).join('；').slice(0, 500);
    } else {
      const combinedHeals = [...locatorHeals];
      if (automation?.ensure_ready && typeof automation.ensure_ready === 'object' && automation.ensure_ready.enabled) {
        const healed = await applyEnsureReady(driver, automation.ensure_ready, {
          baseUrl,
          allowed,
          timeout,
          rebase,
          outcome,
        });
        if (healed.length) combinedHeals.push(...healed);
      }
      if (combinedHeals.length) outcome.healing_actions = combinedHeals;
      const done = steps.filter((r) => !r.check).length;
      const totalChecked = assertions.length + actionEvidenceList.filter((e) => e.expect_kind).length;
      outcome.status = 'Pass';
      outcome.actual = totalChecked
        ? `${done} 个步骤完成，${totalChecked} 条断言通过`
        : `${done} 个步骤完成`;
    }
  } catch (error) {
    const [category, message] = classify(error, driver);
    const lastStep = steps.at(-1);
    if (lastStep && lastStep.status === 'running') {
      lastStep.status = category === 'cancelled' ? 'cancelled' : 'failed';
      lastStep.error = message;
    }
    if (assertions.some((item) => !item.passed)) {
      outcome.status = 'Fail';
      outcome.actual = '页面结果与预期不一致，后续执行中断';
      outcome.category = ASSERTION;
      outcome.reason = assertions.filter((a) => !a.passed).map((a) => `${a.name}（实际：${a.actual}）`).join('；').slice(0, 500);
      outcome.execution_blocker = { category, reason: message };
    } else if (category === 'cancelled') {
      outcome.status = 'Cancelled';
      outcome.reason = message;
      outcome.category = category;
    } else if (acted && ACTION_FAILURE_CATEGORIES.has(category)) {
      assertions.push({
        name: category === ASSERTION ? '动作预期契约验证' : '全部动作可以完成',
        passed: false,
        expected: true,
        actual: message,
        oracle: { source: 'explicit' },
      });
      outcome.status = 'Fail';
      outcome.actual = category === ASSERTION ? '动作预期契约未通过' : '动作未能完成';
      outcome.reason = message;
      outcome.category = category;
    } else {
      outcome.status = 'Blocked';
      outcome.reason = message;
      outcome.category = category;
    }
  }

  if (acted || captureShot) {
    await takeScreenshot(driver, evidenceDir, screenshotName, outcome);
  }
  const definition: UiAutomation = automation && typeof automation === 'object' ? automation : {};
  const actions = definition.actions ?? [];
  const hasInlineExpect = actions.some((s) => s && typeof s === 'object' && s.expect && typeof s.expect === 'object');
  const declared = actions.some((s) => s && typeof s === 'object' && Object.hasOwn(s, 'assertion'))
    || Boolean((definition.assertions ?? []).length)
    || hasInlineExpect;
  const independent = assertions.some((a) => !a.skipped && Object.hasOwn(a, 'oracle') && a.oracle?.source !== 'observation')
    || (hasInlineExpect && actionEvidenceList.some((e) => e.expect_kind));
  const verified = (declared && independent) || (!declared && Boolean(steps.length) && steps.every((s) => s.status === 'done'));
  outcome.verification = verified ? 'verified' : 'unverified';
  outcome.business_status = verified && (outcome.status === 'Pass' || outcome.status === 'Fail')
    ? outcome.status
    : 'Unverified';
  outcome.target_started = steps.some((step) => !step.entry);
  outcome.steps = steps;
  if (kbAppliedAll.length) outcome.kb_applied = kbAppliedAll;
  if (guardsApplied.length) outcome.guards_applied = guardsApplied;
  outcome.assertions = assertions;
  outcome.action_evidence = actionEvidenceList;
  const evidenceSummary = summarizeFlowEvidence(
    definition as unknown as Parameters<typeof summarizeFlowEvidence>[0],
    actionEvidenceList as unknown as Parameters<typeof summarizeFlowEvidence>[1],
    assertions as unknown as Parameters<typeof summarizeFlowEvidence>[2],
    outcome.status,
  ) as unknown as Record<string, unknown>;
  outcome.actions_total = evidenceSummary.actions_total as number;
  outcome.actions_verified = evidenceSummary.actions_verified as number;
  outcome.assertions_total = evidenceSummary.assertions_total as number;
  outcome.assertions_passed = evidenceSummary.assertions_passed as number;
  outcome.cold_replay = !keepPage;
  outcome.evidence_complete = evidenceSummary.evidence_complete as boolean;
  outcome.summary = evidenceSummary;
  outcome.duration_ms = Math.round(performance.now() - started);
  return outcome;
}

function entryActionToUiStep(act: EntryAction): UiStep | null {
  const action = act.action.trim().toLowerCase();
  if (!action) return null;
  if (action === 'goto') {
    const url = act.url || act.locator;
    return url ? { action: 'goto', url, name: act.display_name } : null;
  }
  const locator = act.locator.trim();
  const displayName = act.display_name.trim();
  let locators: UiLocator[] = [];
  if (locator) {
    if (locator.includes('=') && /^(?:testid|role|label|placeholder|text|css|xpath|button|tab|link|textbox|menuitem)=/i.test(locator)) {
      locators = [parseTargetLocator(locator)];
    } else if (/^[#.\[]|^[a-z]+[#.\[:]/i.test(locator)) {
      locators = [{ by: 'css', value: locator }];
    } else {
      locators = [{ by: 'text', value: locator }];
    }
  } else if (displayName) {
    locators = [{ by: 'text', value: displayName }];
  }
  const step: UiStep = {
    action,
    ...(locators.length ? { locators } : {}),
    ...(displayName ? { name: displayName } : {}),
    ...(act.value !== undefined ? { value: act.value } : {}),
  };
  return step;
}

export function buildAnchorPrefixStages(
  projectId: string | null | undefined,
  caseObj: UiCase,
  { root = workspace() }: { root?: string } = {},
): UiSetupStage[] {
  const anchorNodeId = String(caseObj.extensions?.anchor_node_id || '').trim();
  const automation = caseObj.extensions?.automation;
  if (!projectId || !anchorNodeId || automation?.expand_anchor_prefix === false) return [];
  let chain;
  try {
    chain = collectAncestorEntryChain(projectId, anchorNodeId, { root });
  } catch {
    return [];
  }
  if (!chain.nodes.length) return [];
  const existingSetupNodeIds = new Set(
    (Array.isArray(automation?.setup_cases) ? automation.setup_cases : [])
      .map((s) => String(s.node_id || s.case_id || '').trim())
      .filter(Boolean),
  );
  const leafStartUrl = String(automation?.start_url || '').trim();
  const stages: UiSetupStage[] = [];
  for (const node of chain.nodes) {
    if (existingSetupNodeIds.has(node.node_id)) continue;
    const steps = node.entry_actions.map(entryActionToUiStep).filter((s): s is UiStep => s !== null);
    if (!steps.length) continue;
    const nonGotoSteps = steps.filter((s) => s.action !== 'goto');
    const firstGoto = steps.find((s) => s.action === 'goto');
    const stageStartUrl = String(firstGoto?.url || node.sample_url || node.route_pattern || '').trim();
    // Skip redundant single-goto stage that navigates to the exact same URL the leaf already opens with zero extra transitions.
    if (nonGotoSteps.length === 0 && stageStartUrl && leafStartUrl && stageStartUrl === leafStartUrl && stages.length === 0) {
      continue;
    }
    const stageActions = nonGotoSteps.length > 0 ? nonGotoSteps : steps;
    stages.push({
      case_id: `node:${node.node_id}`,
      revision: 1,
      content_hash: node.node_id,
      node_id: node.node_id,
      node_label: node.label,
      automation: {
        ...(stageStartUrl ? { start_url: stageStartUrl } : {}),
        actions: stageActions,
        assertions: [],
      },
    });
  }
  return stages;
}

export async function runCase(
  driver: UiDriver,
  caseObj: UiCase,
  config: UiConfig,
  evidenceDir: string,
  screenshotName: string,
  {
    entry = null,
    keepPage = false,
    postEnterActions = null,
    projectId = null,
    root = workspace(),
    lookupRuntimeRules = null,
    skipPrefixCount = 0,
    autoDismissLoginModal = false,
    skipModalFlow = null,
  }: FlowOptions = {},
): Promise<UiOutcome> {
  const automation = caseObj.extensions?.automation;
  const setup = automation && typeof automation === 'object' ? automation.setup_cases : null;
  const anchorStages = buildAnchorPrefixStages(projectId, caseObj, { root });
  const combinedSetup: UiSetupStage[] = [...anchorStages, ...(Array.isArray(setup) ? setup : [])];
  if (!combinedSetup.length) {
    return _runFlow(driver, automation, config, evidenceDir, screenshotName, {
      entry, keepPage, postEnterActions, projectId, root, lookupRuntimeRules, skipPrefixCount, autoDismissLoginModal, skipModalFlow,
    });
  }
  if (setup) {
    try {
      ir.validate(automation as unknown as Parameters<typeof ir.validate>[0]);
    } catch (err) {
      if ((err as { name?: unknown } | null | undefined)?.name !== 'ValueError') throw err;
      return _runFlow(driver, automation, config, evidenceDir, screenshotName, {
        entry, keepPage, postEnterActions, projectId, root, lookupRuntimeRules, skipPrefixCount, autoDismissLoginModal, skipModalFlow,
      });
    }
  }
  const receipts = await runSetup(driver, combinedSetup, config, evidenceDir, screenshotName, { keepFirst: keepPage, postEnterActions });
  const last = receipts.at(-1);
  let outcome: UiOutcome;
  if (last?.status === 'Pass') {
    outcome = await _runFlow(driver, automation, config, evidenceDir, screenshotName, {
      keepPage: true, entry, projectId, root, lookupRuntimeRules, autoDismissLoginModal,
    });
  } else {
    const cancelled = last?.status === 'Cancelled';
    const failedNodeId = last?.node_id || '';
    const failedNodeLabel = last?.node_label || '';
    let impactedCount = 0;
    if (failedNodeId && projectId) {
      try {
        impactedCount = Math.max(1, countDownstreamAnchoredCases(projectId, failedNodeId, { root }));
      } catch {
        impactedCount = 1;
      }
    }
    const reason = failedNodeId
      ? `共享节点 ${failedNodeId}${failedNodeLabel ? `（${failedNodeLabel}）` : ''} 执行失败（影响下游 ${impactedCount} 条用例）：${last?.reason || last?.status || ''}`
      : `前置用例 ${last?.case_id ?? ''} 未通过：${last?.reason || last?.status || ''}`;
    outcome = {
      status: cancelled ? 'Cancelled' : 'Blocked',
      actual: '',
      category: cancelled ? 'cancelled' : 'prerequisite_failed',
      reason,
      ...(failedNodeId ? { failed_node_id: failedNodeId, failed_node_label: failedNodeLabel, impacted_case_count: impactedCount } : {}),
      verification: 'unverified',
      business_status: 'Unverified',
      steps: [],
      assertions: [],
      action_evidence: [],
      actions_total: 0,
      actions_verified: 0,
      assertions_total: 0,
      assertions_passed: 0,
      cold_replay: !keepPage,
      evidence_complete: false,
      screenshots: [],
      fallbacks: 0,
      duration_ms: 0,
      target_started: false,
    };
  }
  const setupSteps: UiStepRow[] = receipts.map((item, index) => ({
    index,
    text: item.node_id
      ? `共享节点 ${item.node_id}${item.node_label ? ` · ${item.node_label}` : ''}`
      : `前置用例 ${item.case_id} · v${item.revision}`,
    status: item.status === 'Pass' ? 'done' : item.status === 'Cancelled' ? 'cancelled' : 'failed',
    ms: item.duration_ms,
  }));
  const mergedHealing: UiHealRecord[] = [
    ...receipts.flatMap((item) => item.healing_actions ?? []),
    ...(outcome.healing_actions ?? []),
  ];
  return {
    ...outcome,
    cold_replay: !keepPage,
    ...(mergedHealing.length ? { healing_actions: mergedHealing } : {}),
    setup_cases: receipts,
    steps: [...setupSteps, ...(outcome.steps ?? []).map((item) => ({ ...item, index: item.index + setupSteps.length }))],
    screenshots: [...receipts.flatMap((item) => item.screenshots), ...outcome.screenshots],
    duration_ms: (outcome.duration_ms ?? 0) + receipts.reduce((sum, item) => sum + item.duration_ms, 0),
  };
}
