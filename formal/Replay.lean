/- cli/replay.blood replay_valid_steps. Collapse invalid steps first (including
   non-HTTP navigation). Only literal goto and assert_visible/assert_text qualify
   at the endpoints. Other valid actions are allowed in the interior. -/
namespace AutoSkill.Replay

inductive Step where
  | navigate | check | other | invalid
  deriving DecidableEq

def accepts (finalized : Bool) (steps : List Step) : Bool :=
  finalized && decide (2 ≤ steps.length) &&
  steps.head? == some .navigate && steps.getLast? == some .check &&
  steps.all (· != .invalid)

theorem short_rejected (f : Bool) (xs : List Step) (h : xs.length < 2) :
    accepts f xs = false := by
  simp [accepts, Nat.not_le.mpr h]

theorem draft_rejected (xs : List Step) : accepts false xs = false := by
  simp [accepts]

theorem invalid_cannot_be_repaired_by_extension (f : Bool) (xs ys : List Step) :
    accepts f (xs ++ .invalid :: ys) = false := by
  simp [accepts]

theorem endpoints_and_interior (f : Bool) (a b : Step) (xs : List Step) :
    accepts f (a :: (xs ++ [b])) = true ↔
      f = true ∧ a = .navigate ∧ b = .check ∧ .invalid ∉ xs := by
  have len : 2 ≤ (a :: (xs ++ [b])).length := by simp
  have last : (a :: (xs ++ [b])).getLast? = some b := by
    rw [← List.cons_append]
    exact List.getLast?_concat
  simp [accepts, len, last, List.all_eq_true]
  constructor
  · rintro ⟨⟨⟨hf, ha⟩, hb⟩, _, h, _⟩
    exact ⟨hf, ha, hb, fun hx => h _ hx rfl⟩
  · rintro ⟨rfl, rfl, rfl, h⟩
    exact ⟨⟨⟨rfl, rfl⟩, rfl⟩, by decide, fun x hx eq => h (eq ▸ hx), by decide⟩

end AutoSkill.Replay
