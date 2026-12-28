/- skills/autoskill/scripts/export-report.mjs, after selecting the latest run
   for the case and the latest finalized recording in the requested project.
   A missing run is represented by (unlinked, other, false). -/
namespace AutoSkill.Skills

inductive Link where
  | unlinked | current | stale
  deriving DecidableEq

inductive Status where
  | passed | failed | blocked | other
  deriving DecidableEq

structure Outcome where
  shown : Status
  reportRun : Bool
  product : Bool
  locator : Bool

def classify (link : Link) (status : Status) (locatorReason : Bool) : Outcome :=
  let shown := if link == .stale then Status.other else status
  let failed := shown == .failed
  ⟨shown, link != .unlinked && (shown == .passed || failed),
    failed && !locatorReason, failed && locatorReason⟩

theorem stale_never_counts (s : Status) (loc : Bool) :
    (classify .stale s loc).shown = .other ∧
    (classify .stale s loc).reportRun = false ∧
    (classify .stale s loc).product = false ∧
    (classify .stale s loc).locator = false := by
  cases s <;> cases loc <;> decide

theorem report_exactly_current_terminal (l : Link) (s : Status) (loc : Bool) :
    (classify l s loc).reportRun = true ↔
      l = .current ∧ (s = .passed ∨ s = .failed) := by
  cases l <;> cases s <;> cases loc <;> decide

def count (p : Outcome → Bool) : List Outcome → Nat
  | [] => 0
  | x :: xs => (if p x then 1 else 0) + count p xs

def failures (x : Outcome) : Bool := x.shown == .failed

/-- The defect candidate and locator issue totals account for all failures
    exactly once, for arbitrary report lengths. -/
theorem failure_partition (rows : List Outcome)
    (valid : ∀ x ∈ rows, ∃ l s loc, x = classify l s loc) :
    count failures rows = count Outcome.product rows + count Outcome.locator rows := by
  induction rows with
  | nil => rfl
  | cons x xs ih =>
    have tail := ih (fun y hy => valid y (List.mem_cons_of_mem _ hy))
    obtain ⟨l, s, loc, rfl⟩ := valid x (by simp)
    have one :
        (if failures (classify l s loc) then 1 else 0) =
        (if (classify l s loc).product then 1 else 0) +
        (if (classify l s loc).locator then 1 else 0) := by
      cases l <;> cases s <;> cases loc <;> decide
    simp only [count, tail, one]
    omega

end AutoSkill.Skills
