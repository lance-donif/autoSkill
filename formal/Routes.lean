/- Project routes of cli/serve.blood (route_request → route_data).
   One existing project, valid payload for each verb, empty project scope.
   "other" represents an unmatched path. The outer server's special endpoints
   are outside this model. See cli/model_routes_tests.blood for the matrix. -/
namespace AutoSkill.Routes

inductive Verb where
  | get | post | put | patch | delete | options
  deriving DecidableEq

inductive Path where
  | projects | item | other
  deriving DecidableEq

inductive Effect where
  | keep | replace | remove
  deriving DecidableEq

structure Result where
  status : Nat
  effect : Effect := .keep
  deriving DecidableEq

def writes : Verb → Bool
  | .post | .put | .patch | .delete => true
  | _ => false

def handle : Verb → Path → Result
  | .get, .projects | .get, .item => { status := 200 }
  | .post, .projects | .patch, .item => ⟨200, .replace⟩
  | .delete, .projects => ⟨200, .remove⟩
  | _, _ => { status := 404 }

def dispatch (v : Verb) (p : Path) (trusted required valid : Bool) : Result :=
  if !trusted then { status := 403 }
  else if writes v && required && !valid then { status := 401 }
  else handle v p

theorem boundary_first (v : Verb) (p : Path) (required valid : Bool) :
    dispatch v p false required valid = ⟨403, .keep⟩ := by
  simp [dispatch]

theorem auth_before_lookup (v : Verb) (p : Path) (h : writes v = true) :
    dispatch v p true true false = ⟨401, .keep⟩ := by
  simp [dispatch, h]

theorem mutation_iff (v : Verb) (p : Path) (t r a : Bool) :
    (dispatch v p t r a).effect ≠ .keep ↔
      t = true ∧ (r = false ∨ a = true) ∧
      ((p = .projects ∧ (v = .post ∨ v = .delete)) ∨
        (p = .item ∧ v = .patch)) := by
  cases v <;> cases p <;> cases t <;> cases r <;> cases a <;> decide

theorem error_preserves_project (v : Verb) (p : Path) (t r a : Bool)
    (h : (dispatch v p t r a).status ≠ 200) :
    (dispatch v p t r a).effect = .keep := by
  unfold dispatch at *
  split at h <;> simp_all only [if_pos, if_neg] <;> try rfl
  split at h <;> simp_all only [if_pos, if_neg] <;> try rfl
  cases v <;> cases p <;> simp_all [handle]

end AutoSkill.Routes
