namespace AutoSkill.TaskLifecycle

-- Projection of task PATCH. A missing task is handled by the route before this step.
structure Task where
  revision : Nat
  minutes : Nat
  enabled : Bool
  due : Bool
  deriving DecidableEq

def valid (s : Task) : Prop :=
  1 ≤ s.minutes ∧ s.minutes ≤ 525600 ∧ s.enabled = s.due

def edit (s : Task) (expected mins : Nat) (on : Bool) : Task :=
  if expected = s.revision ∧ 1 ≤ mins ∧ mins ≤ 525600 then
    ⟨s.revision + 1, mins, on, on⟩
  else s

theorem rejected_unchanged (s : Task) (r n : Nat) (b : Bool)
    (h : r ≠ s.revision ∨ n < 1 ∨ n > 525600) : edit s r n b = s := by
  unfold edit
  split <;> first | rfl | omega

theorem edit_preserves (s : Task) (r n : Nat) (b : Bool) (h : valid s) :
    valid (edit s r n b) := by
  unfold edit
  split
  · rename_i accepted
    exact ⟨accepted.2.1, accepted.2.2, rfl⟩
  · exact h

theorem retry_idempotent (s : Task) (r n : Nat) (b : Bool) :
    edit (edit s r n b) r n b = edit s r n b := by
  unfold edit
  split <;> simp_all

def restore (s : Task) : Task := { s with enabled := false, due := false }

theorem restore_conserves (s : Task) :
    restore (restore s) = restore s ∧ (restore s).minutes = s.minutes ∧
    (restore s).revision = s.revision ∧ (restore s).due = false := by
  exact ⟨rfl, rfl, rfl, rfl⟩

end AutoSkill.TaskLifecycle
