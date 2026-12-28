/-
  plugin/index.js apply: one lifecycle effect, from the first completed probe
  to disposal. The launcher denotes the result of resolveBloodBinary.
  We count spawn calls and attempts to send SIGTERM, not OS-level success.
  The delayed SIGKILL fallback is outside this model.
-/
namespace AutoSkill.Dsh

inductive Probe where
  | ready | occupied | offline
  deriving DecidableEq

inductive Launcher where
  | missing | native | compiler
  deriving DecidableEq

def spawnCount (probe : Probe) (autoStart active : Bool) (bin : Launcher) : Nat :=
  if !active then 0
  else if probe ≠ .offline ∨ autoStart = false then 0
  else match bin with
    | .missing => 0
    | _ => 1

theorem launch_iff (p : Probe) (a live : Bool) (b : Launcher) :
    spawnCount p a live b = 1 ↔
      p = .offline ∧ a = true ∧ live = true ∧ b ≠ .missing := by
  cases p <;> cases a <;> cases live <;> cases b <;> decide

inductive Event where
  | probeReply | childExit | childError | dispose

-- The lifecycle cannot acquire a new child after the initial launch decision.
def termCount : Bool → List Event → Nat
  | _, [] => 0
  | owned, .probeReply :: es => termCount owned es
  | _, .childExit :: es => termCount false es
  | _, .childError :: es => termCount false es
  | owned, .dispose :: es => (if owned then 1 else 0) + termCount false es

theorem no_unowned_stop (es : List Event) : termCount false es = 0 := by
  induction es with
  | nil => rfl
  | cons e es ih => cases e <;> simp [termCount, ih]

theorem stop_at_most_once (es : List Event) : termCount true es ≤ 1 := by
  induction es with
  | nil => decide
  | cons e es ih => cases e <;> simp [termCount, no_unowned_stop, ih]

theorem stop_requires_launch (p : Probe) (a live : Bool) (b : Launcher)
    (es : List Event) :
    termCount (decide (spawnCount p a live b = 1)) es ≤ spawnCount p a live b := by
  by_cases h : spawnCount p a live b = 1
  · simpa [h] using stop_at_most_once es
  · simp [h, no_unowned_stop]

end AutoSkill.Dsh
