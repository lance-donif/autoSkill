/- cli/serve.blood route_request and cli/security.blood.
   Inputs are classified after HTTP parsing. localHost denotes is_loopback_host,
   originOK means absent or exactly http://<Host>, exactBearer means the
   case-sensitive Bearer prefix and matching token bytes. Length is in bytes. -/
namespace AutoSkill.Security

structure Request where
  localHost : Bool
  originOK : Bool
  write : Bool
  tokenBytes : Nat
  exactBearer : Bool

inductive Verdict where
  | forbidden | unauthorized | dispatch
  deriving DecidableEq

def guardRequest (r : Request) : Verdict :=
  if !(r.localHost && r.originOK) then .forbidden
  else if r.write && r.tokenBytes != 0 && !(r.tokenBytes ≥ 16 && r.exactBearer) then
    .unauthorized
  else .dispatch

theorem boundary_precedes_auth (r : Request) :
    guardRequest r = .forbidden ↔ r.localHost = false ∨ r.originOK = false := by
  unfold guardRequest
  split <;> simp_all <;> split <;> simp_all

theorem dispatch_iff (r : Request) :
    guardRequest r = .dispatch ↔
      (r.localHost = true ∧ r.originOK = true) ∧
      (r.write = true → r.tokenBytes ≠ 0 → 16 ≤ r.tokenBytes ∧ r.exactBearer = true) := by
  simp [guardRequest]
  split
  · rename_i h
    rcases h with h | h <;> simp [h]
  · split <;> simp_all
    rename_i _ h
    intro hlen
    exact h.2.resolve_left (Nat.not_lt.mpr hlen)

theorem short_configured_token_blocks_write (r : Request)
    (hw : r.write = true) (ht : 0 < r.tokenBytes) (hs : r.tokenBytes < 16) :
    guardRequest r ≠ .dispatch := by
  intro h
  exact Nat.not_le.mpr hs (((dispatch_iff r).mp h).2 hw (Nat.ne_of_gt ht)).1

/-- Even a state-changing handler cannot affect a sequence of denied requests. -/
def step {S : Type} (handler : S → Request → S) (s : S) (r : Request) : S :=
  if guardRequest r = .dispatch then handler s r else s

theorem denied_trace_preserves_state {S : Type} (handler : S → Request → S)
    (s : S) (rs : List Request) (h : ∀ r ∈ rs, guardRequest r ≠ .dispatch) :
    rs.foldl (step handler) s = s := by
  induction rs with
  | nil => rfl
  | cons r rs ih =>
    simp only [List.foldl_cons, step, if_neg (h r (by simp))]
    exact ih (fun a ha => h a (List.mem_cons_of_mem _ ha))

end AutoSkill.Security
