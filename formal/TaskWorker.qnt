// TaskWorker.qnt — Formal 8-state async worker specification for autoSkill T07
//
// Models the canonical 8-state lifecycle:
//   queued, claimed, running, passed, failed, blocked, cancelled, interrupted
//
// Safety properties modeled:
//   1. TerminalMonotonicity  — all 5 terminal states (incl. interrupted) are absorbing per attempt
//   2. FencingExclusivity    — strictly monotonic fencing tokens; stale workers never mutate
//   3. IdempotencyAtMostOnce — external side effects execute at most once per (project, idem_key)
//   4. CancelBarrier         — zero new steps/actions after cancel; lease & fence invalidated
//   5. NoBlindWriteRetry     — write_in_flight tasks cannot be reclaimed/retried while unknown
//   6. ProjectIsolation      — idempotency keys and worker ops strictly scoped by project_id
//   7. LeaseAndDeadlineBound — active tasks carry positive lease & deadline; terminals have 0
//   8. StepActionConservation — completed_steps <= issued_actions across crash & recovery
//   9. PauseEnqueueGate      — fault-mode pause halts new enqueues while preserving drain/cancel
//
// Compatibility note: formal/TaskLifecycle.qnt models the 4-boolean schedule config
// (existsTask, interval, armed, due) and remains unchanged. This module models the
// 8-state async worker execution engine (cli/task_worker.blood + T07 HTTP/schedule wiring).

module TaskWorker {
  type WorkerStatus =
    | Queued
    | Claimed
    | Running
    | Passed
    | Failed
    | Blocked
    | Cancelled
    | Interrupted

  type ReconState =
    | Unknown
    | ObservedApplied
    | ObservedNotApplied

  type IdemKey = {
    project: str,
    key: str,
  }

  type TaskRecord = {
    exists: bool,
    project: str,
    idem_key: str,
    status: WorkerStatus,
    revision: int,
    fence: int,
    worker: str,
    lease_until: int,
    deadline: int,
    completed_steps: int,
    issued_actions: int,
    write_in_flight: bool,
    cleanup_pending: bool,
    cancel_requested: bool,
    effect_applied: bool,
    recon: ReconState,
    parent_id: str,
    steps_after_cancel: int,
    cancel_watermark: int,
    first_terminal: WorkerStatus,
    has_terminal: bool,
    prev_revision: int,
    enqueued_while_paused: bool,
  }

  pure val PROJECTS: Set[str] = Set("p1", "p2")
  pure val TASKS: Set[str] = Set("t1", "t2", "t3")
  pure val WORKERS: Set[str] = Set("w1", "w2")
  pure val KEYS: Set[str] = Set("k1", "k2")
  pure val MAX_CLOCK: int = 12
  pure val LEASE_DUR: int = 3
  pure val TIMEOUT_DUR: int = 6
  pure val MAX_STEPS: int = 2

  var clock: int
  var next_fence: int
  var paused: bool
  var tasks: str -> TaskRecord
  // (project, idem_key) -> canonical task_id ("" if unassigned)
  var idem_owner: IdemKey -> str
  // (project, idem_key) -> number of times external side effect fired (must be <= 1)
  var effect_exec_count: IdemKey -> int
  // Ghost counter: cross-project mismatches rejected
  var cross_project_rejects: int
  // Ghost counter: stale fence rejections
  var stale_fence_rejects: int

  pure def isTerminal(s: WorkerStatus): bool =
    match s {
      | Passed => true
      | Failed => true
      | Blocked => true
      | Cancelled => true
      | Interrupted => true
      | _ => false
    }

  pure def isActive(s: WorkerStatus): bool =
    match s {
      | Claimed => true
      | Running => true
      | _ => false
    }

  pure def isStrictValidTransition(from_s: WorkerStatus, to_s: WorkerStatus): bool =
    match from_s {
      | Queued => to_s == Claimed or to_s == Cancelled or to_s == Blocked
      | Claimed => to_s == Running or to_s == Failed or to_s == Blocked or to_s == Cancelled or to_s == Interrupted
      | Running => to_s == Passed or to_s == Failed or to_s == Blocked or to_s == Cancelled or to_s == Interrupted
      | _ => false
    }

  pure def emptyTask: TaskRecord = {
    exists: false,
    project: "",
    idem_key: "",
    status: Queued,
    revision: 0,
    fence: 0,
    worker: "",
    lease_until: 0,
    deadline: 0,
    completed_steps: 0,
    issued_actions: 0,
    write_in_flight: false,
    cleanup_pending: false,
    cancel_requested: false,
    effect_applied: false,
    recon: Unknown,
    parent_id: "",
    steps_after_cancel: 0,
    cancel_watermark: -1,
    first_terminal: Queued,
    has_terminal: false,
    prev_revision: -1,
    enqueued_while_paused: false,
  }

  pure def allIdemKeys: Set[IdemKey] =
    PROJECTS.map(p => KEYS.map(k => { project: p, key: k })).flatten()

  action init = all {
    clock' = 0,
    next_fence' = 1,
    paused' = false,
    tasks' = TASKS.mapBy(_ => emptyTask),
    idem_owner' = allIdemKeys.mapBy(_ => ""),
    effect_exec_count' = allIdemKeys.mapBy(_ => 0),
    cross_project_rejects' = 0,
    stale_fence_rejects' = 0,
  }

  // Toggle fault-mode enqueue pause
  action togglePause = all {
    paused' = not(paused),
    clock' = clock,
    next_fence' = next_fence,
    tasks' = tasks,
    idem_owner' = idem_owner,
    effect_exec_count' = effect_exec_count,
    cross_project_rejects' = cross_project_rejects,
    stale_fence_rejects' = stale_fence_rejects,
  }

  // Advance discrete logical clock
  action tick = all {
    clock < MAX_CLOCK,
    clock' = clock + 1,
    next_fence' = next_fence,
    paused' = paused,
    tasks' = tasks,
    idem_owner' = idem_owner,
    effect_exec_count' = effect_exec_count,
    cross_project_rejects' = cross_project_rejects,
    stale_fence_rejects' = stale_fence_rejects,
  }

  // Enqueue a new task scoped to (project, idem_key).
  // Rejects when paused or when (project, idem_key) already owns a task.
  action enqueue(tid: str, proj: str, key: str): bool = {
    val ik = { project: proj, key: key }
    val t = tasks.get(tid)
    all {
      not(paused),
      not(t.exists),
      idem_owner.get(ik) == "",
      tasks' = tasks.set(tid, {
        ...emptyTask,
        exists: true,
        project: proj,
        idem_key: key,
        status: Queued,
        revision: 1,
        deadline: clock + TIMEOUT_DUR,
        prev_revision: 0,
        enqueued_while_paused: paused,
      }),
      idem_owner' = idem_owner.set(ik, tid),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Claim a queued task, issuing a strictly monotonic fencing token.
  action claimQueued(tid: str, proj: str, w: str): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      t.project == proj,
      t.status == Queued,
      not(t.cancel_requested),
      clock < t.deadline,
      tasks' = tasks.set(tid, {
        ...t,
        status: Claimed,
        revision: t.revision + 1,
        prev_revision: t.revision,
        fence: next_fence,
        worker: w,
        lease_until: clock + LEASE_DUR,
      }),
      next_fence' = next_fence + 1,
      clock' = clock,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Cross-project claim attempt must be rejected with zero mutation.
  action rejectCrossProject(tid: str, wrong_proj: str): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      t.project != wrong_proj,
      cross_project_rejects' = cross_project_rejects + 1,
      tasks' = tasks,
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Reclaim expired lease only when NO write is in flight and NOT cancelled.
  // Allocates a strictly higher fencing token so old worker is fenced out.
  action reclaimExpired(tid: str, proj: str, w: str): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      t.project == proj,
      isActive(t.status),
      not(t.cancel_requested),
      clock >= t.lease_until,
      clock < t.deadline,
      not(t.write_in_flight),
      tasks' = tasks.set(tid, {
        ...t,
        status: Claimed,
        revision: t.revision + 1,
        prev_revision: t.revision,
        fence: next_fence,
        worker: w,
        lease_until: clock + LEASE_DUR,
      }),
      next_fence' = next_fence + 1,
      clock' = clock,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Heartbeat extends lease only with matching fencing token, active state, unexpired lease.
  action heartbeat(tid: str, proj: str, w: str, f: int): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      t.project == proj,
      isActive(t.status),
      not(t.cancel_requested),
      t.worker == w,
      t.fence == f,
      clock < t.lease_until,
      clock < t.deadline,
      tasks' = tasks.set(tid, {
        ...t,
        lease_until: clock + LEASE_DUR,
      }),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Start running (Claimed -> Running) with valid fencing token and live lease.
  action startRunning(tid: str, proj: str, w: str, f: int): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      t.project == proj,
      t.status == Claimed,
      not(t.cancel_requested),
      t.worker == w,
      t.fence == f,
      clock < t.lease_until,
      clock < t.deadline,
      tasks' = tasks.set(tid, {
        ...t,
        status: Running,
        revision: t.revision + 1,
        prev_revision: t.revision,
      }),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Issue a non-mutating (read-only) step while Running with valid fence & lease.
  action execReadStep(tid: str, proj: str, w: str, f: int): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      t.project == proj,
      t.status == Running,
      not(t.cancel_requested),
      t.worker == w,
      t.fence == f,
      clock < t.lease_until,
      clock < t.deadline,
      not(t.write_in_flight),
      t.completed_steps < MAX_STEPS,
      tasks' = tasks.set(tid, {
        ...t,
        issued_actions: t.issued_actions + 1,
        completed_steps: t.completed_steps + 1,
      }),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Begin an external side-effecting write step.
  // Guarded by effect_exec_count[(proj, key)] == 0 so side effect executes AT MOST ONCE.
  action beginWriteStep(tid: str, proj: str, w: str, f: int): bool = {
    val t = tasks.get(tid)
    val ik = { project: proj, key: t.idem_key }
    all {
      t.exists,
      t.project == proj,
      t.status == Running,
      not(t.cancel_requested),
      t.worker == w,
      t.fence == f,
      clock < t.lease_until,
      clock < t.deadline,
      not(t.write_in_flight),
      not(t.effect_applied),
      effect_exec_count.get(ik) == 0,
      t.completed_steps < MAX_STEPS,
      tasks' = tasks.set(tid, {
        ...t,
        issued_actions: t.issued_actions + 1,
        write_in_flight: true,
        recon: Unknown,
      }),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // External target applies the in-flight write exactly once (independent of worker crash).
  action externalEffectApply(tid: str): bool = {
    val t = tasks.get(tid)
    val ik = { project: t.project, key: t.idem_key }
    all {
      t.exists,
      t.write_in_flight,
      not(t.effect_applied),
      effect_exec_count.get(ik) == 0,
      tasks' = tasks.set(tid, {
        ...t,
        effect_applied: true,
      }),
      effect_exec_count' = effect_exec_count.set(ik, effect_exec_count.get(ik) + 1),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Acknowledge completion of write step while worker still holds active lease & fence.
  action finishWriteStep(tid: str, proj: str, w: str, f: int): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      t.project == proj,
      t.status == Running,
      not(t.cancel_requested),
      t.worker == w,
      t.fence == f,
      clock < t.lease_until,
      clock < t.deadline,
      t.write_in_flight,
      t.effect_applied,
      tasks' = tasks.set(tid, {
        ...t,
        write_in_flight: false,
        completed_steps: t.completed_steps + 1,
        recon: ObservedApplied,
      }),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Commit terminal result (Passed/Failed/Blocked) with strict fence, revision, and lease check.
  action commitTerminal(tid: str, proj: str, w: str, f: int, rev: int, target: WorkerStatus): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      t.project == proj,
      isStrictValidTransition(t.status, target),
      isTerminal(target),
      target != Cancelled,
      target != Interrupted,
      t.worker == w,
      t.fence == f,
      t.revision == rev,
      not(t.cancel_requested),
      clock < t.lease_until,
      // Passed requires no unresolved in-flight write
      (target != Passed) or not(t.write_in_flight),
      tasks' = tasks.set(tid, {
        ...t,
        status: target,
        revision: t.revision + 1,
        prev_revision: t.revision,
        lease_until: 0,
        fence: 0,
        worker: "",
        first_terminal: if (t.has_terminal) t.first_terminal else target,
        has_terminal: true,
      }),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Stale worker commit (wrong fence or already terminal) must be rejected with zero mutation.
  action rejectStaleCommit(tid: str, stale_f: int): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      stale_f < next_fence,
      stale_f != t.fence or isTerminal(t.status),
      stale_fence_rejects' = stale_fence_rejects + 1,
      tasks' = tasks,
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
    }
  }

  // Cancel barrier: invalidates lease & fence, records issued_actions watermark,
  // preserves write_in_flight & cleanup_pending if a write was active.
  action cancel(tid: str, proj: str, rev: int): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      t.project == proj,
      not(isTerminal(t.status)),
      t.revision == rev,
      tasks' = tasks.set(tid, {
        ...t,
        status: Cancelled,
        revision: t.revision + 1,
        prev_revision: t.revision,
        lease_until: 0,
        fence: 0,
        worker: "",
        cancel_requested: true,
        cleanup_pending: t.cleanup_pending or t.write_in_flight,
        cancel_watermark: t.issued_actions,
        first_terminal: if (t.has_terminal) t.first_terminal else Cancelled,
        has_terminal: true,
      }),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Worker crash or execution timeout transitions active task -> Interrupted (absorbing per attempt).
  // Preserves write_in_flight, sets cleanup_pending if write_in_flight, clears lease & fence.
  action interruptOrTimeout(tid: str): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      isActive(t.status),
      clock >= t.lease_until or clock >= t.deadline,
      tasks' = tasks.set(tid, {
        ...t,
        status: Interrupted,
        revision: t.revision + 1,
        prev_revision: t.revision,
        lease_until: 0,
        fence: 0,
        worker: "",
        cleanup_pending: t.cleanup_pending or t.write_in_flight,
        first_terminal: if (t.has_terminal) t.first_terminal else Interrupted,
        has_terminal: true,
      }),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Reconciliation of an Interrupted task resolves knowledge of external write state
  // WITHOUT mutating the terminal status of the interrupted attempt (strict monotonicity!).
  action reconcileInterrupted(tid: str): bool = {
    val t = tasks.get(tid)
    all {
      t.exists,
      t.status == Interrupted,
      t.write_in_flight,
      t.recon == Unknown,
      val outcome = if (t.effect_applied) ObservedApplied else ObservedNotApplied
      tasks' = tasks.set(tid, {
        ...t,
        recon: outcome,
        write_in_flight: false,
        cleanup_pending: false,
        completed_steps: if (t.effect_applied) t.completed_steps + 1 else t.completed_steps,
        revision: t.revision + 1,
        prev_revision: t.revision,
      }),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      idem_owner' = idem_owner,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Safe retry after interruption: ONLY spawns a NEW task attempt (new tid, linked via parent_id),
  // inheriting the same (project, idem_key) and effect_applied flag so side effects never duplicate!
  // Forbidden if write_in_flight is still unresolved or effect was already applied!
  action spawnRetryAttempt(old_tid: str, new_tid: str): bool = {
    val old_t = tasks.get(old_tid)
    val new_t = tasks.get(new_tid)
    val ik = { project: old_t.project, key: old_t.idem_key }
    all {
      not(paused),
      old_t.exists,
      old_t.status == Interrupted,
      idem_owner.get(ik) == old_tid,
      not(old_t.write_in_flight),
      not(old_t.effect_applied),
      old_tid != new_tid,
      not(new_t.exists),
      tasks' = tasks.set(new_tid, {
        ...emptyTask,
        exists: true,
        project: old_t.project,
        idem_key: old_t.idem_key,
        status: Queued,
        revision: 1,
        prev_revision: 0,
        deadline: clock + TIMEOUT_DUR,
        completed_steps: old_t.completed_steps,
        issued_actions: old_t.issued_actions,
        effect_applied: old_t.effect_applied,
        parent_id: old_tid,
      }),
      idem_owner' = idem_owner.set(ik, new_tid),
      clock' = clock,
      next_fence' = next_fence,
      paused' = paused,
      effect_exec_count' = effect_exec_count,
      cross_project_rejects' = cross_project_rejects,
      stale_fence_rejects' = stale_fence_rejects,
    }
  }

  // Non-deterministic step across all valid actions
  action step = any {
    togglePause,
    tick,
    nondet tid = oneOf(TASKS)
    nondet p = oneOf(PROJECTS)
    nondet k = oneOf(KEYS)
    enqueue(tid, p, k),
    nondet tid = oneOf(TASKS)
    nondet p = oneOf(PROJECTS)
    nondet w = oneOf(WORKERS)
    claimQueued(tid, p, w),
    nondet tid = oneOf(TASKS)
    nondet p = oneOf(PROJECTS)
    rejectCrossProject(tid, p),
    nondet tid = oneOf(TASKS)
    nondet p = oneOf(PROJECTS)
    nondet w = oneOf(WORKERS)
    reclaimExpired(tid, p, w),
    nondet tid = oneOf(TASKS)
    nondet p = oneOf(PROJECTS)
    nondet w = oneOf(WORKERS)
    nondet f = oneOf(0.to(next_fence))
    heartbeat(tid, p, w, f),
    nondet tid = oneOf(TASKS)
    nondet p = oneOf(PROJECTS)
    nondet w = oneOf(WORKERS)
    nondet f = oneOf(0.to(next_fence))
    startRunning(tid, p, w, f),
    nondet tid = oneOf(TASKS)
    nondet p = oneOf(PROJECTS)
    nondet w = oneOf(WORKERS)
    nondet f = oneOf(0.to(next_fence))
    execReadStep(tid, p, w, f),
    nondet tid = oneOf(TASKS)
    nondet p = oneOf(PROJECTS)
    nondet w = oneOf(WORKERS)
    nondet f = oneOf(0.to(next_fence))
    beginWriteStep(tid, p, w, f),
    nondet tid = oneOf(TASKS)
    externalEffectApply(tid),
    nondet tid = oneOf(TASKS)
    nondet p = oneOf(PROJECTS)
    nondet w = oneOf(WORKERS)
    nondet f = oneOf(0.to(next_fence))
    finishWriteStep(tid, p, w, f),
    nondet tid = oneOf(TASKS)
    nondet p = oneOf(PROJECTS)
    nondet w = oneOf(WORKERS)
    nondet f = oneOf(0.to(next_fence))
    nondet s = oneOf(Set(Passed, Failed, Blocked))
    commitTerminal(tid, p, w, f, tasks.get(tid).revision, s),
    nondet tid = oneOf(TASKS)
    nondet f = oneOf(0.to(next_fence))
    rejectStaleCommit(tid, f),
    nondet tid = oneOf(TASKS)
    nondet p = oneOf(PROJECTS)
    cancel(tid, p, tasks.get(tid).revision),
    nondet tid = oneOf(TASKS)
    interruptOrTimeout(tid),
    nondet tid = oneOf(TASKS)
    reconcileInterrupted(tid),
    nondet old_tid = oneOf(TASKS)
    nondet new_tid = oneOf(TASKS)
    spawnRetryAttempt(old_tid, new_tid),
  }

  // ========================================================================
  // Safety Invariants
  // ========================================================================

  // 1. Terminal monotonicity: once any terminal status is reached, status never changes.
  val TerminalMonotonicityInv = TASKS.forall(tid => {
    val t = tasks.get(tid)
    t.has_terminal implies (isTerminal(t.status) and t.status == t.first_terminal)
  })

  // 2. Fencing exclusivity: active tasks hold strictly positive monotonic fence < next_fence.
  val FencingInv = TASKS.forall(tid => {
    val t = tasks.get(tid)
    (t.exists and isActive(t.status)) implies (t.fence > 0 and t.fence < next_fence and t.worker != "")
  })

  // 3. Idempotency at-most-once: external side effects execute at most once per (project, key).
  val IdempotencyAtMostOnceInv = allIdemKeys.forall(ik =>
    effect_exec_count.get(ik) <= 1
  )

  // 4. Cancel barrier: after cancel, zero new steps/actions, no active lease/fence.
  val CancelBarrierInv = TASKS.forall(tid => {
    val t = tasks.get(tid)
    (t.exists and (t.cancel_requested or t.status == Cancelled)) implies all {
      t.status == Cancelled,
      t.lease_until == 0,
      t.fence == 0,
      t.worker == "",
      t.steps_after_cancel == 0,
      t.issued_actions == t.cancel_watermark,
    }
  })

  // 5. No blind write retry: write_in_flight tasks cannot be Queued or Passed.
  val NoBlindWriteRetryInv = TASKS.forall(tid => {
    val t = tasks.get(tid)
    (t.exists and t.write_in_flight) implies (t.status != Queued and t.status != Passed)
  })

  // 6. Project isolation: every owned idem_key points to an existing task in that exact project.
  val ProjectIsolationInv = allIdemKeys.forall(ik => {
    val owner = idem_owner.get(ik)
    owner != "" implies all {
      tasks.get(owner).exists,
      tasks.get(owner).project == ik.project,
      tasks.get(owner).idem_key == ik.key,
    }
  })

  // 7. Lease bounds: active tasks have positive lease & deadline; terminals have lease == 0.
  val LeaseBoundInv = TASKS.forall(tid => {
    val t = tasks.get(tid)
    t.exists implies all {
      isActive(t.status) implies (t.lease_until > 0 and t.deadline > 0),
      isTerminal(t.status) implies (t.lease_until == 0 and t.fence == 0),
    }
  })

  // 8. Step/action conservation: completed_steps never exceeds issued_actions.
  val StepActionConservationInv = TASKS.forall(tid => {
    val t = tasks.get(tid)
    t.exists implies t.completed_steps <= t.issued_actions
  })

  // 9. Revision monotonicity: every existing task has revision > prev_revision.
  val RevisionMonotonicInv = TASKS.forall(tid => {
    val t = tasks.get(tid)
    t.exists implies t.revision > t.prev_revision
  })

  // 10. Pause gate: no task was ever enqueued while paused == true.
  val PauseGateInv = TASKS.forall(tid => {
    val t = tasks.get(tid)
    t.exists implies not(t.enqueued_while_paused)
  })

  // Combined safety invariant
  val AllSafety = and {
    TerminalMonotonicityInv,
    FencingInv,
    IdempotencyAtMostOnceInv,
    CancelBarrierInv,
    NoBlindWriteRetryInv,
    ProjectIsolationInv,
    LeaseBoundInv,
    StepActionConservationInv,
    RevisionMonotonicInv,
    PauseGateInv,
  }

  // Non-vacuity witnesses (proving the simulator genuinely exercises all 8 states & key paths)
  val wQueued = TASKS.exists(tid => tasks.get(tid).exists and tasks.get(tid).status == Queued)
  val wClaimed = TASKS.exists(tid => tasks.get(tid).exists and tasks.get(tid).status == Claimed)
  val wRunning = TASKS.exists(tid => tasks.get(tid).exists and tasks.get(tid).status == Running)
  val wPassed = TASKS.exists(tid => tasks.get(tid).exists and tasks.get(tid).status == Passed)
  val wFailed = TASKS.exists(tid => tasks.get(tid).exists and tasks.get(tid).status == Failed)
  val wBlocked = TASKS.exists(tid => tasks.get(tid).exists and tasks.get(tid).status == Blocked)
  val wCancelled = TASKS.exists(tid => tasks.get(tid).exists and tasks.get(tid).status == Cancelled)
  val wInterrupted = TASKS.exists(tid => tasks.get(tid).exists and tasks.get(tid).status == Interrupted)
  val wEffectApplied = allIdemKeys.exists(ik => effect_exec_count.get(ik) == 1)
  val wReconciled = TASKS.exists(tid => tasks.get(tid).exists and tasks.get(tid).recon != Unknown)
  val wRetrySpawned = TASKS.exists(tid => tasks.get(tid).exists and tasks.get(tid).parent_id != "")
  val wCrossProjRej = cross_project_rejects > 0
  val wStaleFenceRej = stale_fence_rejects > 0

  // Deterministic scenario tests (run via `quint test`)
  run retryAfterUnappliedCrashTest =
    init
      .then(enqueue("t1", "p1", "k1"))
      .then(claimQueued("t1", "p1", "w1"))
      .then(startRunning("t1", "p1", "w1", 1))
      .then(beginWriteStep("t1", "p1", "w1", 1))
      .then(tick).then(tick).then(tick)
      .then(interruptOrTimeout("t1"))
      .then(reconcileInterrupted("t1"))
      .then(spawnRetryAttempt("t1", "t2"))
      .then(all {
        assert(AllSafety),
        assert(wRetrySpawned),
        assert(tasks.get("t1").status == Interrupted),
        assert(tasks.get("t2").status == Queued),
        assert(tasks.get("t2").parent_id == "t1"),
        assert(idem_owner.get({ project: "p1", key: "k1" }) == "t2"),
        tasks' = tasks, clock' = clock, next_fence' = next_fence, paused' = paused,
        idem_owner' = idem_owner, effect_exec_count' = effect_exec_count,
        cross_project_rejects' = cross_project_rejects, stale_fence_rejects' = stale_fence_rejects,
      })

  run reconcileAppliedNoDuplicateTest =
    init
      .then(enqueue("t1", "p1", "k1"))
      .then(claimQueued("t1", "p1", "w1"))
      .then(startRunning("t1", "p1", "w1", 1))
      .then(beginWriteStep("t1", "p1", "w1", 1))
      .then(externalEffectApply("t1"))
      .then(tick).then(tick).then(tick)
      .then(interruptOrTimeout("t1"))
      .then(reconcileInterrupted("t1"))
      .then(all {
        assert(AllSafety),
        assert(effect_exec_count.get({ project: "p1", key: "k1" }) == 1),
        assert(tasks.get("t1").status == Interrupted),
        assert(tasks.get("t1").recon == ObservedApplied),
        assert(tasks.get("t1").completed_steps == 1),
        assert(tasks.get("t1").issued_actions == 1),
        // Retry is strictly forbidden once effect_applied == true
        assert(not(tasks.get("t1").write_in_flight)),
        tasks' = tasks, clock' = clock, next_fence' = next_fence, paused' = paused,
        idem_owner' = idem_owner, effect_exec_count' = effect_exec_count,
        cross_project_rejects' = cross_project_rejects, stale_fence_rejects' = stale_fence_rejects,
      })

  run cancelBarrierAndProjectIsolationTest =
    init
      .then(enqueue("t1", "p1", "k1"))
      .then(enqueue("t2", "p2", "k1")) // Same key in different project MUST succeed!
      .then(claimQueued("t1", "p1", "w1"))
      .then(startRunning("t1", "p1", "w1", 1))
      .then(execReadStep("t1", "p1", "w1", 1))
      .then(cancel("t1", "p1", 3))
      .then(rejectStaleCommit("t1", 1))
      .then(rejectCrossProject("t2", "p1"))
      .then(claimQueued("t2", "p2", "w2"))
      .then(all {
        assert(AllSafety),
        assert(tasks.get("t1").status == Cancelled),
        assert(tasks.get("t1").issued_actions == 1),
        assert(tasks.get("t1").cancel_watermark == 1),
        assert(tasks.get("t1").fence == 0),
        assert(tasks.get("t2").status == Claimed),
        assert(tasks.get("t2").project == "p2"),
        assert(stale_fence_rejects == 1),
        assert(cross_project_rejects == 1),
        tasks' = tasks, clock' = clock, next_fence' = next_fence, paused' = paused,
        idem_owner' = idem_owner, effect_exec_count' = effect_exec_count,
        cross_project_rejects' = cross_project_rejects, stale_fence_rejects' = stale_fence_rejects,
      })
}
