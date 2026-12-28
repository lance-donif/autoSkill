/- Two distinct recording IDs started for the same project and case, before
   either is closed. The projection tracks status and latest_case_script's
   source, not the case title (which rec_finish also writes). -/
namespace AutoSkill.Record

inductive Phase where
  | active | finalized | cancelled
  deriving DecidableEq

inductive Close where
  | finish | cancel

def close : Phase → Close → Phase
  | .active, .finish => .finalized
  | .active, .cancel => .cancelled
  | s, _ => s

inductive Session where
  | older | newer
  deriving DecidableEq

abbrev State := Session → Phase
abbrev Event := Session × Close

def step (s : State) (e : Event) : State :=
  fun i => if i = e.1 then close (s i) e.2 else s i

def latest (s : State) : Option Session :=
  if s .newer = .finalized then some .newer
  else if s .older = .finalized then some .older
  else none

theorem terminal_stable (s : State) (i : Session) (es : List Event)
    (h : s i ≠ .active) : es.foldl step s i = s i := by
  induction es generalizing s with
  | nil => rfl
  | cons e es ih =>
    have same : step s e i = s i := by
      unfold step
      split
      · cases v : s i <;> simp_all [close]
      · rfl
    exact (ih (step s e) (by rwa [same])).trans same

theorem independent_closes_commute (s : State) (a b : Event) (h : a.1 ≠ b.1) :
    step (step s a) b = step (step s b) a := by
  funext i
  unfold step
  by_cases ha : i = a.1
  · simp [ha, h]
  · simp [ha]

theorem newer_finalization_wins (s : State) (es : List Event)
    (h : s .newer = .finalized) : latest (es.foldl step s) = some .newer := by
  simp [latest, terminal_stable s .newer es (by simp [h]), h]

theorem newer_cancelled_falls_back (s : State) (es : List Event)
    (h : s .newer = .cancelled) (old : s .older = .finalized) :
    latest (es.foldl step s) = some .older := by
  simp [latest, terminal_stable s .newer es (by simp [h]),
    terminal_stable s .older es (by simp [old]), h, old]

end AutoSkill.Record
