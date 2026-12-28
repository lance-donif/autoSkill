/- Fixed-offset daily or single-weekday weekly rules in cli/schedule.blood.
   The caller supplies the slot in the current local period and its length
   (one day or one week). Integer timestamps assume representable i64 results.
   Variable local offsets and cron parsing are outside this arithmetic model. -/
namespace AutoSkill.Schedule

def nextDue (now slot period : Int) : Int :=
  if now < slot then slot else slot + period

theorem strictly_future_within_period (now slot period : Int)
    (lo : slot - period ≤ now) (hi : now < slot + period) :
    now < nextDue now slot period ∧ nextDue now slot period ≤ now + period := by
  unfold nextDue
  split <;> omega

-- Any occurrence in or after the current period is no earlier than the
-- computed deadline, provided that occurrence is still in the future.
theorem earliest_future (now slot period : Int) (k : Nat)
    (positive : 0 < period) (future : now < slot + k * period) :
    nextDue now slot period ≤ slot + k * period := by
  cases k with
  | zero => simp at future; simp [nextDue, future]
  | succ k =>
    have nonneg : 0 ≤ (k : Int) * period :=
      Int.mul_nonneg (by omega) (by omega)
    rw [Int.natCast_succ, Int.add_mul, Int.one_mul]
    unfold nextDue
    split <;> omega

theorem no_duplicate_at_deadline (slot period : Int) :
    nextDue slot slot period = slot + period := by
  simp [nextDue]

theorem fixed_offset (now slot period offset : Int) :
    nextDue (now + offset) slot period - offset = nextDue now (slot - offset) period := by
  unfold nextDue
  split <;> split <;> omega

end AutoSkill.Schedule
