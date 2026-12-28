/- frontend/js/core.js: api and takePrefetch. A revision is present iff the
   caller supplied a truthy validator. Payload includes a null decode fallback. -/
namespace AutoSkill.Api

inductive Outcome where
  | payload | unchanged | httpError
  deriving DecidableEq

def classify (status : Nat) (validator : Bool) : Outcome :=
  if status = 304 ∧ validator then .unchanged
  else if 200 ≤ status ∧ status < 300 then .payload
  else .httpError

theorem payload_iff_success (status : Nat) (validator : Bool) :
    classify status validator = .payload ↔ 200 ≤ status ∧ status < 300 := by
  unfold classify
  split
  · rename_i h
    simp [h.left]
  · split <;> simp_all

theorem unchanged_iff_validated (status : Nat) (validator : Bool) :
    classify status validator = .unchanged ↔ status = 304 ∧ validator := by
  unfold classify
  split <;> simp_all
  split <;> simp_all

theorem failed_status_rejected (status : Nat) (validator : Bool) (h : status ≥ 400) :
    classify status validator = .httpError := by
  simp [classify, show status ≠ 304 by omega, show ¬ status < 300 by omega]

/- Projection onto one prefetch key, excluding new prefetch insertions.
   The output pair is (reuse cached request, key remains cached). -/
def take (present get conditional signaled : Bool) (ageMs : Nat) : Bool × Bool :=
  if !get then (false, false)
  else if conditional || signaled then (false, present)
  else (present && decide (ageMs < 5000), false)

theorem reuse_iff_fresh_plain_get (p g c s : Bool) (age : Nat) :
    (take p g c s age).1 = true ↔
      p = true ∧ g = true ∧ c = false ∧ s = false ∧ age < 5000 := by
  cases g <;> cases c <;> cases s <;> simp [take]

theorem consumed_or_invalidated (p g c s : Bool) (age : Nat)
    (h : (take p g c s age).1 = true ∨ g = false)
    (g' c' s' : Bool) (age' : Nat) :
    take (take p g c s age).2 g' c' s' age' = (false, false) := by
  have gone : (take p g c s age).2 = false := by
    cases g <;> cases c <;> cases s <;> simp_all [take]
  rw [gone]
  cases g' <;> cases c' <;> cases s' <;> rfl

end AutoSkill.Api
