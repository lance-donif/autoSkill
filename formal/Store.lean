/-
  store.blood delete_project, after the project lookup succeeds.
  Each of the seven reverse scans takes a project id projection on rows.
  The scanned suffix holds the surviving rows in their original order.
  Assumptions: valid vector indices, successful removal and unique project ids.
  Knowledge and secret metadata are outside these seven scans.
-/
namespace AutoSkill.Store

variable {Row : Type} (owner : Row → String)

def scan (p : String) : List Row → List Row → List Row
  | [], kept => kept
  | x :: xs, kept => scan p xs (if owner x = p then kept else x :: kept)

def cascade (p : String) (rows : List Row) : List Row :=
  scan owner p rows.reverse []

theorem scan_suffix (p : String) (xs kept : List Row) :
    scan owner p xs kept =
      xs.reverse.filter (fun x => owner x != p) ++ kept := by
  induction xs generalizing kept with
  | nil => rfl
  | cons x xs ih =>
    by_cases h : owner x = p <;>
      simp [scan, ih, List.filter_append, h]

theorem stable_filter (p : String) (rows : List Row) :
    cascade owner p rows = rows.filter (fun x => owner x != p) := by
  simp [cascade, scan_suffix]

theorem retained_iff (p : String) (rows : List Row) (x : Row) :
    x ∈ cascade owner p rows ↔ x ∈ rows ∧ owner x ≠ p := by
  simp [stable_filter]

theorem sibling_unchanged (p q : String) (h : q ≠ p) (rows : List Row) :
    (cascade owner p rows).filter (fun x => owner x == q) =
      rows.filter (fun x => owner x == q) := by
  rw [stable_filter, List.filter_filter]
  apply congrArg (fun f => rows.filter f)
  funext x
  by_cases eq : owner x = q <;> simp [eq, h]

theorem commute (p q : String) (rows : List Row) :
    cascade owner q (cascade owner p rows) =
      cascade owner p (cascade owner q rows) := by
  simp only [stable_filter, List.filter_filter]
  apply congrArg (fun f => rows.filter f)
  funext x
  exact Bool.and_comm _ _

end AutoSkill.Store
