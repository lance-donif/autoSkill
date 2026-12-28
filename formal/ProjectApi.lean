import Api
import Routes
import Security

open AutoSkill AutoSkill.Routes

namespace AutoSkill.ProjectApi

-- Relate parsed credentials to the two Boolean flags consumed by dispatch.
theorem guard_agreement (v : Verb) (p : Path) (localHost originOK exactBearer : Bool)
    (bytes : Nat) :
    dispatch v p (localHost && originOK) (bytes != 0) (bytes ≥ 16 && exactBearer) =
      match Security.guardRequest ⟨localHost, originOK, writes v, bytes, exactBearer⟩ with
      | .forbidden => ⟨403, .keep⟩
      | .unauthorized => ⟨401, .keep⟩
      | .dispatch => handle v p := by
  unfold dispatch Security.guardRequest
  split <;> simp_all
  split <;> simp_all

-- Every project mutation must be visible as a success to the frontend.
theorem client_error_preserves_state (v : Verb) (p : Path) (trusted required valid cached : Bool)
    (h : Api.classify (dispatch v p trusted required valid).status cached ≠ .payload) :
    (dispatch v p trusted required valid).effect = .keep := by
  apply error_preserves_project
  intro eq
  exact h ((Api.payload_iff_success _ _).mpr (by rw [eq]; decide))

end AutoSkill.ProjectApi

-- Emit the complete method/path/origin matrix for a loopback server without
-- a configured token. tests/support/project-api.mjs checks it over HTTP.
def main : IO Unit := do
  let verbs : List (Verb × String) := [(.get,"GET"), (.post,"POST"), (.put,"PUT"),
    (.patch,"PATCH"), (.delete,"DELETE"), (.options,"OPTIONS")]
  let paths : List (Path × String) := [(.projects,"/projects"), (.item,"/projects/demo"),
    (.other,"/projects/demo/unknown")]
  for (v, method) in verbs do
    for (p, path) in paths do
      for trusted in [true, false] do
        let r := dispatch v p trusted false false
        let payload := Api.classify r.status false == .payload
        let effect := match r.effect with
          | .keep => "keep"
          | .replace => "replace"
          | .remove => "remove"
        IO.println s!"{method} {path} {trusted} {r.status} {payload} {effect}"
