/-
  Frontend projection and in-flight start operations.
  Indices are zero-based. Status values other than running/failed have identical
  highlighting semantics. See tests/frontend-model.test.mjs for the JS checks.
-/
namespace AutoSkill.Frontend

inductive Stage where
  | running | failed | other

inductive Highlight where
  | pass | running | fail | idle

def highlight (stage : Stage) (completed index : Nat) : Highlight :=
  if index < completed then .pass
  else if index = completed then
    match stage with
    | .running => .running
    | .failed => .fail
    | .other => .idle
  else .idle

theorem passed_iff_completed (stage : Stage) (n i : Nat) :
    highlight stage n i = .pass ↔ i < n := by
  by_cases h : i < n
  · simp [highlight, h]
  · cases stage <;> by_cases eq : i = n <;> simp [highlight, h, eq]

theorem active_iff_cursor (stage : Stage) (n i : Nat) :
    highlight stage n i = .running ↔ i = n ∧ stage = .running := by
  by_cases eq : i = n
  · subst i
    cases stage <;> simp [highlight]
  · cases stage <;> by_cases h : i < n <;> simp [highlight, eq, h]

theorem unique_active (stage : Stage) (n i j : Nat)
    (hi : highlight stage n i = .running) (hj : highlight stage n j = .running) :
    i = j :=
  ((active_iff_cursor stage n i).mp hi).1.trans ((active_iff_cursor stage n j).mp hj).1.symm

def evidence (screenshot : Bool) (completed index : Nat) : Option Nat :=
  if screenshot && decide (index < completed) then some (index + 1) else none

theorem evidence_iff_passed_shot (stage : Stage) (shot : Bool) (n i number : Nat) :
    evidence shot n i = some number ↔
      shot = true ∧ highlight stage n i = .pass ∧ i + 1 = number := by
  rw [passed_iff_completed]
  cases shot <;> by_cases h : i < n <;> simp [evidence, h]

/- A key identifies the UI action. A token models the identity of its promise.
   Settlement (success or failure) here includes execution of the finally handler. -/
abbrev Pending := Nat → Option Nat

def start (p : Pending) (key token : Nat) : Pending :=
  fun k => if k = key then some ((p k).getD token) else p k

def settle (p : Pending) (key : Nat) : Pending :=
  fun k => if k = key then none else p k

theorem duplicate_coalesces (p : Pending) (k first second : Nat) :
    start (start p k first) k second = start p k first := by
  funext j
  by_cases h : j = k <;> simp [start, h]

theorem other_key_unchanged (p : Pending) (k j token : Nat) (h : j ≠ k) :
    start p k token j = p j ∧ settle p k j = p j := by
  simp [start, settle, h]

theorem retry_after_settlement (p : Pending) (k token : Nat) :
    start (settle p k) k token k = some token := by
  simp [start, settle]

-- core.js hashchange, with a fixed list of normally returning guards.
-- Only literal false vetoes notification. The hash itself has already changed.
-- The first component counts calls up to and including the first veto.
def notify : List Bool → Nat × Bool
  | [] => (0, true)
  | false :: _ => (1, false)
  | true :: gs => ((notify gs).1 + 1, (notify gs).2)

theorem listeners_iff_no_veto (gs : List Bool) :
    (notify gs).2 = true ↔ false ∉ gs := by
  induction gs with
  | nil => simp [notify]
  | cons g gs ih => cases g <;> simp [notify, ih]

theorem first_veto_stops_dispatch (before after : List Bool) (h : false ∉ before) :
    notify (before ++ false :: after) = (before.length + 1, false) := by
  induction before with
  | nil => rfl
  | cons g gs ih => cases g <;> simp_all [notify]

end AutoSkill.Frontend
