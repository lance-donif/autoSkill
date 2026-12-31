/-
  AutoSkillInvariants.lean
  Formal specification and machine-checked proofs (Lean 4 core / Init only)
  of the core mathematical invariants enforced by autoSkill's quality gates,
  progress reconciliation, DSH step-status projection, compaction persistence,
  structural deduplication, row normalization, and out-of-scope validation.

  Guarantees: ZERO sorry, ZERO axiom, ZERO admit.
-/

namespace AutoSkill

/-! ## 1. Control Attribution & Full-Coverage Verdict (P0-01, P0-02) -/

inductive CoverageVerdict where
  | completePass
  | blockedZeroControls
  | blockedUnattributed
  | incomplete
  deriving DecidableEq, Repr

structure AttributionState where
  observed : Nat
  attributed : Nat
  verifiedNonInteractive : Bool
  allRequiredPassed : Bool
  deriving DecidableEq, Repr

def canClaimFullCoverage (s : AttributionState) : Bool :=
  (s.observed > 0 || s.verifiedNonInteractive) && (s.attributed ≥ s.observed)

def evaluateVerdict (s : AttributionState) : CoverageVerdict :=
  if s.observed = 0 && !s.verifiedNonInteractive then
    .blockedZeroControls
  else if s.attributed < s.observed then
    .blockedUnattributed
  else if s.allRequiredPassed then
    .completePass
  else
    .incomplete

/-- P0-01: Zero observed controls without explicit non-interactive verification blocks full coverage. -/
theorem zero_controls_blocks_full_coverage (s : AttributionState)
    (hObs : s.observed = 0)
    (hNonInt : s.verifiedNonInteractive = false) :
    canClaimFullCoverage s = false ∧ evaluateVerdict s ≠ .completePass := by
  constructor
  · simp [canClaimFullCoverage, hObs, hNonInt]
  · simp [evaluateVerdict, hObs, hNonInt]

/-- P0-02: Fewer attributed controls than observed controls blocks full coverage. -/
theorem unattributed_blocks_full_coverage (s : AttributionState)
    (hLt : s.attributed < s.observed) :
    canClaimFullCoverage s = false ∧ evaluateVerdict s ≠ .completePass := by
  constructor
  · have hNotGe : ¬ (s.attributed ≥ s.observed) := Nat.not_le_of_lt hLt
    simp [canClaimFullCoverage, hNotGe]
  · simp [evaluateVerdict, hLt]
    split <;> simp

/-- P0-02 converse soundness: A completePass verdict implies controls are sound. -/
theorem complete_pass_implies_controls_sound (s : AttributionState)
    (hPass : evaluateVerdict s = .completePass) :
    (s.observed > 0 ∨ s.verifiedNonInteractive = true) ∧ s.attributed ≥ s.observed := by
  unfold evaluateVerdict at hPass
  split at hPass
  · contradiction
  · rename_i hNotZero
    split at hPass
    · contradiction
    · rename_i hNotLt
      constructor
      · cases hV : s.verifiedNonInteractive with
        | true => exact Or.inr rfl
        | false =>
          apply Or.inl
          cases hO : s.observed with
          | zero =>
            simp [hO, hV] at hNotZero
          | succ n =>
            exact Nat.succ_pos n
      · exact Nat.le_of_not_lt hNotLt

/-! ## 2. Progress Reconciliation (P1-01 Run B) -/

structure ProgressState where
  executed : Nat
  judged : Nat
  deriving DecidableEq, Repr

def reconcileProgress (s : ProgressState) : ProgressState :=
  { executed := Nat.max s.executed s.judged, judged := s.judged }

/-- P1-01 Run B: After reconciliation, executed >= judged always holds. -/
theorem reconcile_executed_ge_judged (s : ProgressState) :
    (reconcileProgress s).executed ≥ (reconcileProgress s).judged := by
  simp [reconcileProgress, Nat.le_max_right]

/-- P1-01 Run B: Reconciliation is monotonic on executed count. -/
theorem reconcile_executed_mono (s : ProgressState) :
    (reconcileProgress s).executed ≥ s.executed := by
  simp [reconcileProgress, Nat.le_max_left]

/-- P1-01 Run B: Reconciliation is idempotent. -/
theorem reconcile_idempotent (s : ProgressState) :
    reconcileProgress (reconcileProgress s) = reconcileProgress s := by
  simp [reconcileProgress, Nat.max_assoc]

/-! ## 3. DSH Step-Status Projection (P1-01 Run A) -/

structure StepStatusState where
  designCases : Nat
  executedCases : Nat
  publishedCases : Nat
  verifiedCount : Nat
  scopeDone : Nat
  deriving DecidableEq, Repr

def normalizeStepStatus (s : StepStatusState) : StepStatusState :=
  { designCases := Nat.max s.designCases s.publishedCases
  , executedCases := Nat.max s.executedCases (Nat.max s.verifiedCount s.scopeDone)
  , publishedCases := s.publishedCases
  , verifiedCount := s.verifiedCount
  , scopeDone := s.scopeDone
  }

/-- P1-01 Run A: design_cases >= published_cases. -/
theorem step_status_design_ge_published (s : StepStatusState) :
    (normalizeStepStatus s).designCases ≥ (normalizeStepStatus s).publishedCases := by
  simp [normalizeStepStatus, Nat.le_max_right]

/-- P1-01 Run A: executed_cases >= verifiedCount and executed_cases >= scopeDone. -/
theorem step_status_executed_ge_verified_and_done (s : StepStatusState) :
    (normalizeStepStatus s).executedCases ≥ (normalizeStepStatus s).verifiedCount ∧
    (normalizeStepStatus s).executedCases ≥ (normalizeStepStatus s).scopeDone := by
  simp [normalizeStepStatus]
  constructor
  · exact Nat.le_trans (Nat.le_max_left _ _) (Nat.le_max_right _ _)
  · exact Nat.le_trans (Nat.le_max_right _ _) (Nat.le_max_right _ _)

/-- P1-01 Run A: Step-status normalization is idempotent. -/
theorem step_status_idempotent (s : StepStatusState) :
    normalizeStepStatus (normalizeStepStatus s) = normalizeStepStatus s := by
  simp [normalizeStepStatus, Nat.max_assoc]

/-! ## 4. Compaction Coverage Mode Persistence -/

inductive CoverageMode where
  | fullCoverage
  | targeted
  deriving DecidableEq, Repr

def compactCoverageMode (prev next : CoverageMode) : CoverageMode :=
  match prev, next with
  | .fullCoverage, _ => .fullCoverage
  | .targeted, m => m

/-- Compaction never downgrades fullCoverage to targeted. -/
theorem compact_mode_never_downgrades_full (m : CoverageMode) :
    compactCoverageMode .fullCoverage m = .fullCoverage := by
  rfl

/-! ## 5. Structural Deduplication (Title Invariance) -/

structure CaseRecord where
  title : String
  route : String
  actionKind : String
  boundaryKey : String
  deriving DecidableEq, Repr

structure StructuralSignature where
  route : String
  actionKind : String
  boundaryKey : String
  deriving DecidableEq, Repr

def structuralSignature (c : CaseRecord) : StructuralSignature :=
  { route := c.route, actionKind := c.actionKind, boundaryKey := c.boundaryKey }

/-- Renaming a case title preserves its structural signature. -/
theorem signature_title_invariant (c : CaseRecord) (newTitle : String) :
    structuralSignature { c with title := newTitle } = structuralSignature c := by
  rfl

/-! ## 6. Row Template Normalization Idempotence -/

inductive RowId where
  | concrete (idx : Nat)
  | template
  deriving DecidableEq, Repr

def normalizeRow (r : RowId) : RowId :=
  match r with
  | .concrete _ => .template
  | .template => .template

/-- Row template normalization is idempotent. -/
theorem normalize_row_idempotent (r : RowId) :
    normalizeRow (normalizeRow r) = normalizeRow r := by
  cases r <;> rfl

/-! ## 7. Out-of-Scope Reason Validation -/

def isValidOutOfScope (exactOrPrefixMatch : Bool) (reasonLen : Nat) : Bool :=
  exactOrPrefixMatch && (reasonLen ≥ 6)

/-- Short exclusion reasons (< 6 non-whitespace chars) are always rejected. -/
theorem out_of_scope_rejects_short_reason (exactOrPrefixMatch : Bool) (reasonLen : Nat)
    (hShort : reasonLen < 6) :
    isValidOutOfScope exactOrPrefixMatch reasonLen = false := by
  have hNotGe : ¬ (reasonLen ≥ 6) := Nat.not_le_of_lt hShort
  simp [isValidOutOfScope, hNotGe]

/-! ## 8. Functional-First Case Priority Ordering -/

inductive CasePriority where
  | styleOnly
  | functionalRead
  | functionalNegativeBoundary
  | functionalMutation
  deriving DecidableEq, Repr

def priorityRank : CasePriority → Nat
  | .styleOnly => 0
  | .functionalRead => 1
  | .functionalNegativeBoundary => 2
  | .functionalMutation => 3

/-- Every functional priority strictly outranks styleOnly. -/
theorem functional_outranks_style (p : CasePriority) (hFunc : p ≠ .styleOnly) :
    priorityRank p > priorityRank .styleOnly := by
  cases p <;> simp [priorityRank] at hFunc ⊢

/-! ## 9. Mutation Postcondition Effective Gate -/

inductive PostconditionKind where
  | styleOnly
  | persistedDataEffect
  | visibleDomainEffect
  deriving DecidableEq, Repr

def effectiveMutationPass : PostconditionKind → Bool
  | .styleOnly => false
  | .persistedDataEffect => true
  | .visibleDomainEffect => true

/-- A mutation case whose postcondition is styleOnly cannot pass the functional effective gate. -/
theorem style_only_blocks_mutation_pass :
    effectiveMutationPass .styleOnly = false := by
  rfl

/-! ## 10. Negative Signal Classifier Soundness -/

structure SignalInput where
  hasNegatedProse : Bool
  hasExplicitError : Bool
  checked : Bool
  hasRejectionContext : Bool
  isPlainRadioToggle : Bool
  deriving DecidableEq, Repr

def isNegative (s : SignalInput) : Bool :=
  s.hasExplicitError
  || s.hasRejectionContext
  || (!s.hasNegatedProse && !s.isPlainRadioToggle && !s.checked)

/-- Negated happy-path prose without explicit error or rejection context cannot be classified as negative. -/
theorem negated_prose_non_negative (s : SignalInput)
    (hNegProse : s.hasNegatedProse = true)
    (hNoErr : s.hasExplicitError = false)
    (hNoRej : s.hasRejectionContext = false) :
    isNegative s = false := by
  simp [isNegative, hNegProse, hNoErr, hNoRej]

/-- Plain radio mutual-exclusivity (checked = false) without rejection context or explicit error cannot be classified as negative. -/
theorem radio_toggle_non_negative (s : SignalInput)
    (hRadio : s.isPlainRadioToggle = true)
    (hUnchecked : s.checked = false)
    (hNoRej : s.hasRejectionContext = false)
    (hNoErr : s.hasExplicitError = false) :
    isNegative s = false := by
  simp [isNegative, hRadio, hUnchecked, hNoRej, hNoErr]

/-! ## 11. Center Role Local-Only Route Isolation (P0-01) -/

inductive ServerRole where
  | center
  | worker
  | client
  deriving DecidableEq, Repr

inductive RouteClass where
  | publicHealth
  | centerAdmin
  | workerApi
  | localOnly
  deriving DecidableEq, Repr

inductive AccessVerdict where
  | allow
  | denyRemote
  | denyRole
  deriving DecidableEq, Repr

def decideRouteAccess (role : ServerRole) (route : RouteClass) (isLocal : Bool) : AccessVerdict :=
  match route with
  | .publicHealth => .allow
  | .localOnly =>
    if isLocal then .allow else .denyRemote
  | .centerAdmin =>
    if role == .center then
      if isLocal then .allow else .denyRemote
    else
      .denyRole
  | .workerApi =>
    match role with
    | .center | .worker => .allow
    | .client => .denyRole

/-- P0-01: Any allowed access to centerAdmin strictly requires a local caller and center role. -/
theorem center_admin_requires_local (role : ServerRole) (isLocal : Bool)
    (hAllow : decideRouteAccess role .centerAdmin isLocal = .allow) :
    role = .center ∧ isLocal = true := by
  cases role <;> cases isLocal <;> simp [decideRouteAccess] at hAllow ⊢

/-- P0-01 corollary: Non-local requests to centerAdmin are never allowed. -/
theorem center_admin_denies_remote (role : ServerRole) :
    decideRouteAccess role .centerAdmin false ≠ .allow := by
  cases role <;> simp [decideRouteAccess]

/-! ## 12. Plaintext Credential Storage & Log Scrub Completeness (P0-02) -/

structure SecretRegistry where
  registeredSecrets : List String
  scrubbedLiterals : List String
  deriving DecidableEq, Repr

def S_registered_secrets (r : SecretRegistry) : List String :=
  r.registeredSecrets

def S_scrubbed_literals (r : SecretRegistry) : List String :=
  r.scrubbedLiterals

def scrubComplete (r : SecretRegistry) : Prop :=
  ∀ x, x ∈ S_registered_secrets r → x ∈ S_scrubbed_literals r

def scrubToken (scrubbed : List String) (token : String) : String :=
  if token ∈ scrubbed then "[REDACTED]" else token

/-- P0-02: Set-inclusion theorem: when scrubbed literals cover registered secrets,
    every registered secret is contained in the scrubbed literal set. -/
theorem registered_secrets_subset_scrubbed (r : SecretRegistry)
    (hCov : scrubComplete r) :
    ∀ s, s ∈ S_registered_secrets r → s ∈ S_scrubbed_literals r :=
  hCov

/-- P0-02: Any plaintext secret registered in the registry is scrubbed to [REDACTED]. -/
theorem plaintext_secret_scrubbed (r : SecretRegistry) (secret : String)
    (hCov : scrubComplete r)
    (hReg : secret ∈ S_registered_secrets r) :
    scrubToken (S_scrubbed_literals r) secret = "[REDACTED]" := by
  have hIn : secret ∈ S_scrubbed_literals r := hCov secret hReg
  simp [scrubToken, hIn]

/-! ## 13. Null Normalization Preservation (P1-03) -/

inductive OptionField where
  | none
  | empty
  | present (val : String)
  deriving DecidableEq, Repr

def normalizeText (f : OptionField) (fallback : String) : String :=
  match f with
  | .none => fallback
  | .empty => fallback
  | .present v => v

/-- P1-03: Normalizing a missing (none) field always returns the caller-supplied fallback. -/
theorem normalize_none_uses_fallback (fallback : String) :
    normalizeText .none fallback = fallback := by
  rfl

/-- P1-03: Normalizing none with a non-"None" fallback never emits the literal string "None". -/
theorem normalize_none_ne_none_literal (fallback : String)
    (hNe : fallback ≠ "None") :
    normalizeText .none fallback ≠ "None" := by
  simp [normalizeText, hNe]

/-! ## 14. Bounded Decode & Limit Order Consistency (P1-04) -/

inductive DecodeVerdict where
  | accept
  | reject
  deriving DecidableEq, Repr

structure DecodeLimits where
  declaredLimit : Nat
  parserMaxFileSize : Nat
  httpMaxBodyBytes : Nat
  maxEntryBytes : Nat
  deriving DecidableEq, Repr

def limitOrderConsistent (cfg : DecodeLimits) : Prop :=
  cfg.declaredLimit ≤ cfg.parserMaxFileSize ∧ cfg.parserMaxFileSize ≤ cfg.httpMaxBodyBytes

def decodeVerdict (cfg : DecodeLimits) (decompressedLen : Nat) : DecodeVerdict :=
  if decompressedLen > cfg.maxEntryBytes then .reject else .accept

/-- P1-04: Consistent limit ordering is transitive: declaredLimit ≤ httpMaxBodyBytes. -/
theorem declared_le_http_body (cfg : DecodeLimits)
    (hOrder : limitOrderConsistent cfg) :
    cfg.declaredLimit ≤ cfg.httpMaxBodyBytes :=
  Nat.le_trans hOrder.1 hOrder.2

/-- P1-04: Any decompressed entry exceeding maxEntryBytes is unconditionally rejected. -/
theorem decompressed_over_limit_rejected (cfg : DecodeLimits) (decompressedLen : Nat)
    (hOver : decompressedLen > cfg.maxEntryBytes) :
    decodeVerdict cfg decompressedLen = .reject := by
  simp [decodeVerdict, hOver]

/-! ## 15. Bridge Fail-Closed & Token Soundness (P1-05) -/

inductive ParseOutcome where
  | ok
  | parseError
  deriving DecidableEq, Repr

def allowBridgeExec (outcome : ParseOutcome) (hasValidToken : Bool) : Bool :=
  match outcome with
  | .ok => hasValidToken
  | .parseError => false

/-- P1-05: Any bridge parse failure fails closed regardless of token status. -/
theorem bridge_parse_failure_is_fail_closed (hasValidToken : Bool) :
    allowBridgeExec .parseError hasValidToken = false := by
  rfl

/-- P1-05: Missing or invalid token always denies bridge execution regardless of parse outcome. -/
theorem bridge_missing_token_always_denied (outcome : ParseOutcome) :
    allowBridgeExec outcome false = false := by
  cases outcome <;> rfl

/-! ## 16. Patch Application All-or-Nothing Rollback (P1-06) -/

structure PatchTx (α : Type) where
  initialState : α
  stagedState : α
  appliedOk : Bool
  deriving DecidableEq, Repr

def commitOrRollback {α : Type} (tx : PatchTx α) : α :=
  if tx.appliedOk then tx.stagedState else tx.initialState

/-- P1-06: Failed patch application preserves the exact initial state (all-or-nothing rollback). -/
theorem patch_failure_preserves_initial_state {α : Type} (tx : PatchTx α)
    (hFail : tx.appliedOk = false) :
    commitOrRollback tx = tx.initialState := by
  simp [commitOrRollback, hFail]

/-! ## 17. Lock Error Partition & Bounded Wait (P2-09, P2-10) -/

inductive PosixLockErr where
  | eagain
  | ewouldblock
  | eacces
  | eperm
  | ebadf
  | einval
  | other
  deriving DecidableEq, Repr

inductive LockAction where
  | retryBusy
  | failFatal
  deriving DecidableEq, Repr

def classifyPosixLockErr : PosixLockErr → LockAction
  | .eagain => .retryBusy
  | .ewouldblock => .retryBusy
  | .eacces => .failFatal
  | .eperm => .failFatal
  | .ebadf => .failFatal
  | .einval => .failFatal
  | .other => .failFatal

/-- P2-09: EACCES is strictly classified as fatal and never treated as transient contention/busy. -/
theorem eacces_never_treated_as_busy :
    classifyPosixLockErr .eacces ≠ .retryBusy := by
  simp [classifyPosixLockErr]

inductive WaitOutcome where
  | acquired (attemptsUsed : Nat)
  | timedOut (attemptsUsed : Nat)
  deriving DecidableEq, Repr

def waitLoop (maxAttempts : Nat) (acquiredAt : Nat → Bool) (used : Nat) : Nat → WaitOutcome
  | 0 => .timedOut used
  | remaining + 1 =>
    if acquiredAt used then
      .acquired used
    else if used + 1 ≤ maxAttempts then
      waitLoop maxAttempts acquiredAt (used + 1) remaining
    else
      .timedOut used

/-- P2-10: Bounded lock wait always terminates within at most remaining + used steps. -/
theorem bounded_wait_terminates (maxAttempts : Nat) (acquiredAt : Nat → Bool)
    (used remaining : Nat) :
    ∃ out, waitLoop maxAttempts acquiredAt used remaining = out ∧
      match out with
      | .acquired n => n ≤ used + remaining
      | .timedOut n => n ≤ used + remaining := by
  induction remaining generalizing used with
  | zero =>
    exact ⟨.timedOut used, rfl, Nat.le_refl used⟩
  | succ k ih =>
    unfold waitLoop
    by_cases hAcq : acquiredAt used = true
    · exact ⟨.acquired used, by simp [hAcq], Nat.le_add_right used (k + 1)⟩
    · have hFalse : acquiredAt used = false := Bool.eq_false_iff.mpr hAcq
      by_cases hBound : used + 1 ≤ maxAttempts
      · obtain ⟨out, hEq, hLe⟩ := ih (used + 1)
        refine ⟨out, by simp [hFalse, hBound, hEq], ?_⟩
        cases out with
        | acquired n =>
          simp at hLe ⊢
          omega
        | timedOut n =>
          simp at hLe ⊢
          omega
      · exact ⟨.timedOut used, by simp [hFalse, hBound], Nat.le_add_right used (k + 1)⟩

/-! ## 18. HostJournal Serialized Orthogonal Merge Monotonicity (P2-12) -/

structure HostJournalState where
  phase : String
  active_case_id : String
  deriving DecidableEq, Repr

structure HostJournalPatch where
  phase? : Option String
  active_case_id? : Option String
  deriving DecidableEq, Repr

def mergeJournal (s : HostJournalState) (p : HostJournalPatch) : HostJournalState :=
  { phase := match p.phase? with | some v => v | none => s.phase
  , active_case_id := match p.active_case_id? with | some v => v | none => s.active_case_id
  }

/-- P2-12: Serialized merge of orthogonal patches p1 (updates phase only) and
    p2 (updates active_case_id only) preserves both p1's phase and p2's active_case_id. -/
theorem orthogonal_merge_preserves_both (s : HostJournalState)
    (newPhase newCaseId : String) :
    let p1 : HostJournalPatch := { phase? := some newPhase, active_case_id? := none }
    let p2 : HostJournalPatch := { phase? := none, active_case_id? := some newCaseId }
    (mergeJournal (mergeJournal s p1) p2).phase = newPhase ∧
    (mergeJournal (mergeJournal s p1) p2).active_case_id = newCaseId := by
  simp [mergeJournal]

/-! ## 19. WAL Cache Invalidation for Scrub Literals (P0-2 Follow-up) -/

structure ScrubCacheKey where
  dbStamp : Nat
  walStamp : Nat
  deriving DecidableEq, Repr

def isCacheHit (cached current : ScrubCacheKey) : Bool :=
  decide (cached = current)

/-- If the SQLite WAL stamp advances even while the main db file stamp is unchanged,
    the scrub cache key MUST miss and trigger a reload of fresh credentials. -/
theorem wal_dirty_invalidates_scrub_cache (cached current : ScrubCacheKey)
    (_hDbSame : current.dbStamp = cached.dbStamp)
    (hWalDirty : current.walStamp ≠ cached.walStamp) :
    isCacheHit cached current = false := by
  unfold isCacheHit
  simp only [decide_eq_false_iff_not]
  intro hEq
  exact hWalDirty (by rw [hEq])

/-! ## 20. Declared-Size Tight Inflate Bound (P1-4 Follow-up) -/

def effectiveMaxOutput (maxEntryBytes declaredFileSize : Nat) : Nat :=
  Nat.max 1 (Nat.min maxEntryBytes declaredFileSize)

/-- node:zlib requires maxOutputLength >= 1; clamping with Nat.max 1 prevents ERR_OUT_OF_RANGE on 0-byte deflated entries. -/
theorem effective_max_output_pos (maxEntryBytes declaredFileSize : Nat) :
    effectiveMaxOutput maxEntryBytes declaredFileSize ≥ 1 := by
  unfold effectiveMaxOutput
  exact Nat.le_max_left 1 _

/-- Combined rejection: if declaredFileSize >= 1 and actual > declaredFileSize, zlib aborts;
    if declaredFileSize = 0 and actual >= 1, either zlib aborts (actual > 1) or post-inflate length check rejects (actual = 1). -/
theorem inflated_exceeding_declared_rejected_combined
    (maxEntryBytes declaredFileSize actual : Nat)
    (hOver : actual > declaredFileSize) :
    actual > effectiveMaxOutput maxEntryBytes declaredFileSize ∨
      (declaredFileSize = 0 ∧ actual = 1 ∧ actual ≠ declaredFileSize) := by
  unfold effectiveMaxOutput
  by_cases hZero : declaredFileSize = 0
  · subst hZero
    by_cases hOne : actual = 1
    · right; exact ⟨rfl, hOne, by omega⟩
    · left
      change actual > Nat.max 1 (Nat.min maxEntryBytes 0)
      have hMinZ : Nat.min maxEntryBytes 0 = 0 := Nat.le_antisymm (Nat.min_le_right _ _) (Nat.zero_le _)
      rw [hMinZ]
      have hMax1 : Nat.max 1 0 = 1 := rfl
      rw [hMax1]
      omega
  · left
    have hPos : 1 ≤ declaredFileSize := by omega
    have hMin : Nat.min maxEntryBytes declaredFileSize ≤ declaredFileSize := Nat.min_le_right _ _
    have hMax : Nat.max 1 (Nat.min maxEntryBytes declaredFileSize) ≤ declaredFileSize :=
      Nat.max_le.mpr ⟨hPos, hMin⟩
    exact Nat.lt_of_le_of_lt hMax hOver

/-! ## 21. EffectKind vs HttpMethod Orthogonality (T2 Follow-up) -/

inductive EffectKind where
  | readOnly
  | mutating
  deriving DecidableEq, Repr

inductive HttpMethod where
  | GET
  | POST
  deriving DecidableEq, Repr

structure OpSpec where
  method : HttpMethod
  effect : EffectKind
  deriving DecidableEq, Repr

def isReadOnlyOp (op : OpSpec) : Bool :=
  op.effect == .readOnly

def isMutatingOp (op : OpSpec) : Bool :=
  op.effect == .mutating

/-- A read-only POST query (such as coverage.gaps) preserves disjointness between
    read-only and mutating operation sets because effect is orthogonal to HTTP method. -/
theorem post_readonly_preserves_effect_partition (op : OpSpec)
    (_hPost : op.method = .POST) :
    ¬ (isReadOnlyOp op = true ∧ isMutatingOp op = true) := by
  unfold isReadOnlyOp isMutatingOp
  cases op.effect <;> decide


/-! ## 22. PNG Bounded Exact-Length Decode -/

structure PngHeader where
  width : Nat
  height : Nat
  bitDepth : Nat
  colorType : Nat
  compression : Nat
  filterMethod : Nat
  interlace : Nat
  deriving DecidableEq, Repr

def pngChannels (colorType : Nat) : Nat :=
  match colorType with
  | 6 => 4
  | 2 => 3
  | 4 => 2
  | 0 => 1
  | 3 => 1
  | _ => 0

def validPngHeader (maxDim maxPixels : Nat) (h : PngHeader) : Prop :=
  0 < h.width ∧ h.width ≤ maxDim ∧
  0 < h.height ∧ h.height ≤ maxDim ∧
  h.width * h.height ≤ maxPixels ∧
  h.bitDepth = 8 ∧
  h.compression = 0 ∧
  h.filterMethod = 0 ∧
  h.interlace = 0 ∧
  0 < pngChannels h.colorType

inductive PngDecodeVerdict where
  | accept
  | reject
  deriving DecidableEq, Repr

def decodePngStreamVerdict
    (expectedRawLen actualInflatedLen maxFilterByte paletteLen maxPaletteIdx colorType : Nat) : PngDecodeVerdict :=
  if actualInflatedLen != expectedRawLen then
    .reject
  else if maxFilterByte > 4 then
    .reject
  else if colorType == 3 && (paletteLen < 3 || paletteLen % 3 != 0 || maxPaletteIdx * 3 + 2 >= paletteLen) then
    .reject
  else
    .accept

/-- Bounded PNG header guarantees RGBA allocation never exceeds 16 MiB. -/
theorem png_rgba_bytes_bounded (h : PngHeader)
    (hValid : validPngHeader 4096 4194304 h) :
    h.width * h.height * 4 ≤ 16777216 := by
  have hPix : h.width * h.height ≤ 4194304 := hValid.2.2.2.2.1
  omega

/-- Truncated or oversized inflated IDAT stream is always rejected (never zero-padded). -/
theorem png_truncated_idat_rejected
    (expectedRawLen actualInflatedLen maxFilterByte paletteLen maxPaletteIdx colorType : Nat)
    (hMismatch : actualInflatedLen ≠ expectedRawLen) :
    decodePngStreamVerdict expectedRawLen actualInflatedLen maxFilterByte paletteLen maxPaletteIdx colorType = .reject := by
  unfold decodePngStreamVerdict
  have hBne : (actualInflatedLen != expectedRawLen) = true := bne_iff_ne.mpr hMismatch
  simp [hBne]

/-- Any PNG scanline filter byte > 4 is always rejected. -/
theorem png_invalid_filter_rejected
    (expectedRawLen actualInflatedLen maxFilterByte paletteLen maxPaletteIdx colorType : Nat)
    (hBadFilter : maxFilterByte > 4) :
    decodePngStreamVerdict expectedRawLen actualInflatedLen maxFilterByte paletteLen maxPaletteIdx colorType = .reject := by
  unfold decodePngStreamVerdict
  by_cases hLen : (actualInflatedLen != expectedRawLen) = true
  · simp [hLen]
  · simp [hLen, hBadFilter]

/-! ## 23. Constraint-to-Design Boundary Slot Completeness -/

inductive ConstraintBoundaryKind where
  | min
  | belowMin
  | max
  | aboveMax
  | dateMin
  | dateBeforeMin
  | dateMax
  | dateAfterMax
  | belowMinLen
  | minLen
  | maxLen
  | aboveMaxLen
  | fileOversize
  | patternInvalid
  | invalidAccept
  deriving DecidableEq, Repr

inductive DesignScenarioSlot where
  | boundaryMin
  | boundaryMinMinus1
  | boundaryMax
  | boundaryMaxPlus1
  | boundaryDateMin
  | boundaryDateMinMinus1
  | boundaryDateMax
  | boundaryDateMaxPlus1
  | boundaryLengthMinMinus1
  | boundaryLengthMin
  | boundaryLengthMax
  | boundaryLengthMaxPlus1
  | boundaryFileSizeMaxPlus1
  | equivalenceInvalidPattern
  | equivalenceInvalidFileType
  deriving DecidableEq, Repr

def mapConstraintBoundaryToSlot (k : ConstraintBoundaryKind) : DesignScenarioSlot :=
  match k with
  | .min => .boundaryMin
  | .belowMin => .boundaryMinMinus1
  | .max => .boundaryMax
  | .aboveMax => .boundaryMaxPlus1
  | .dateMin => .boundaryDateMin
  | .dateBeforeMin => .boundaryDateMinMinus1
  | .dateMax => .boundaryDateMax
  | .dateAfterMax => .boundaryDateMaxPlus1
  | .belowMinLen => .boundaryLengthMinMinus1
  | .minLen => .boundaryLengthMin
  | .maxLen => .boundaryLengthMax
  | .aboveMaxLen => .boundaryLengthMaxPlus1
  | .fileOversize => .boundaryFileSizeMaxPlus1
  | .patternInvalid => .equivalenceInvalidPattern
  | .invalidAccept => .equivalenceInvalidFileType

/-- Every constraint boundary kind maps injectively to a distinct design scenario slot
    (zero missing aliases, zero cross-slot collisions). -/
theorem constraint_boundary_slot_injective (a b : ConstraintBoundaryKind)
    (hEq : mapConstraintBoundaryToSlot a = mapConstraintBoundaryToSlot b) :
    a = b := by
  cases a <;> cases b <;> first | rfl | cases hEq

/-! ## 24. Scoped POM Uniqueness, Zero-Area Clone Exclusion, Prefix-DAG Dual Replay & Hookless Seal (G3-R2-10) -/

/-- Locator candidate evaluated within a scoped container anchor. -/
structure LocatorCandidate where
  selectorId : Nat
  containerRank : Nat
  strictMatchCount : Nat
  boundingAreaPx : Nat
  isVisible : Bool
  isOffscreen : Bool
  deriving DecidableEq, Repr

/-- Eligibility predicate for locking a scoped POM locator. -/
def isEligibleLocator (c : LocatorCandidate) : Bool :=
  (c.strictMatchCount == 1) && (c.boundingAreaPx > 0) && c.isVisible && !c.isOffscreen

/-- Locked scoped POM locator selector witnessing strict uniqueness inside its container. -/
def selectScopedPom (c : LocatorCandidate) : Option LocatorCandidate :=
  if isEligibleLocator c then some c else none

/-- G3-R2-10 (1): Any accepted scoped POM locator strictly matches exactly 1 element
    with positive bounding area and is neither hidden nor offscreen. -/
theorem scoped_pom_strict_unique (c selected : LocatorCandidate)
    (hSel : selectScopedPom c = some selected) :
    selected.strictMatchCount = 1 ∧
    selected.boundingAreaPx > 0 ∧
    selected.isVisible = true ∧
    selected.isOffscreen = false := by
  unfold selectScopedPom isEligibleLocator at hSel
  by_cases hElig : ((c.strictMatchCount == 1) && (c.boundingAreaPx > 0) && c.isVisible && !c.isOffscreen) = true
  · simp [hElig] at hSel
    subst hSel
    simp only [Bool.and_eq_true, beq_iff_eq, decide_eq_true_eq, Bool.not_eq_true'] at hElig
    exact ⟨hElig.1.1.1, hElig.1.1.2, hElig.1.2, hElig.2⟩
  · simp [hElig] at hSel

/-- G3-R2-10 (2): A zero-area, hidden, or offscreen clone candidate is never selected
    as a locked locator (filters e.g. Mailchimp -5000px and hidden DOM clones). -/
theorem zero_area_clone_never_selected (c : LocatorCandidate)
    (hClone : c.boundingAreaPx = 0 ∨ c.isVisible = false ∨ c.isOffscreen = true) :
    selectScopedPom c = none := by
  unfold selectScopedPom isEligibleLocator
  rcases hClone with hArea | hHid | hOff
  · simp [hArea]
  · simp [hHid]
  · simp [hOff]

/-- Execution verdict produced by a replay mode (trie vs clean-room standalone). -/
inductive ReplayVerdict where
  | pass
  | fail (code : Nat)
  deriving DecidableEq, Repr

/-- Materialized case carrying both L3 leaf delta and standalone expanded steps. -/
structure DualCase where
  caseId : Nat
  l3LeafSteps : Nat
  prefixSteps : Nat
  standaloneSteps : Nat
  trieVerdict : ReplayVerdict
  standaloneVerdict : ReplayVerdict
  deriving DecidableEq, Repr

/-- Canary equivalence gate holds iff every case in the suite has matching trie and standalone verdicts. -/
def dualReplayEquivalent (cases : List DualCase) : Prop :=
  ∀ c, c ∈ cases → c.trieVerdict = c.standaloneVerdict

/-- Total steps for a prefix-DAG cluster where shared setup executes once. -/
def totalTrieSteps (setupSteps : Nat) (cases : List DualCase) : Nat :=
  setupSteps + cases.foldr (fun c acc => c.l3LeafSteps + acc) 0

/-- Total steps for flat clean-room execution of expanded standalone cases. -/
def totalFlatSteps (cases : List DualCase) : Nat :=
  cases.foldr (fun c acc => c.standaloneSteps + acc) 0

/-- G3-R2-10 (3): When the canary equivalence gate succeeds and each case expands to
    `prefixCost + l3LeafSteps`, trie replay agrees with standalone replay on every case
    and strictly reduces total steps whenever there are at least 2 cases and positive prefix cost. -/
theorem prefix_dag_dual_replay_equivalence (cases : List DualCase) (prefixCost : Nat)
    (hEquiv : dualReplayEquivalent cases)
    (hExp : ∀ c, c ∈ cases → c.standaloneSteps = prefixCost + c.l3LeafSteps)
    (hMulti : cases.length ≥ 2)
    (hPosPrefix : prefixCost > 0) :
    (∀ c, c ∈ cases → c.trieVerdict = c.standaloneVerdict) ∧
    totalTrieSteps prefixCost cases < totalFlatSteps cases := by
  refine ⟨hEquiv, ?_⟩
  have hFlat : ∀ (xs : List DualCase),
      (∀ c, c ∈ xs → c.standaloneSteps = prefixCost + c.l3LeafSteps) →
      totalFlatSteps xs = xs.length * prefixCost + xs.foldr (fun c acc => c.l3LeafSteps + acc) 0 := by
    intro xs hxs
    induction xs with
    | nil => simp [totalFlatSteps]
    | cons x rest ih =>
      have hx := hxs x (by simp)
      have hrest := ih (fun c hc => hxs c (by simp [hc]))
      simp only [totalFlatSteps, List.foldr_cons, List.length_cons] at hrest ⊢
      rw [hx, hrest]
      rw [Nat.add_mul, Nat.one_mul]
      omega
  have hFlatEq := hFlat cases hExp
  unfold totalTrieSteps
  rw [hFlatEq]
  have hMul : 2 * prefixCost ≤ cases.length * prefixCost := Nat.mul_le_mul_right prefixCost hMulti
  omega

/-- Hookless report seal state for a test project. -/
structure HooklessSealState where
  frozenDenominator : Nat
  plannedCount : Nat
  pendingCases : Nat
  astErrors : Nat
  canaryEquivalent : Bool
  sealValid : Bool
  deriving DecidableEq, Repr

/-- Exact G3-R2-10 exit-code gate classifier for `report --seal`. -/
def hooklessSealExit (s : HooklessSealState) : Nat :=
  if s.plannedCount < s.frozenDenominator then 42
  else if s.astErrors > 0 then 43
  else if s.pendingCases > 0 then 44
  else if !s.canaryEquivalent then 45
  else if !s.sealValid then 46
  else 0

/-- G3-R2-10 (4): A sealed exit code 0 implies complete, non-shrunk, AST-clean,
    100%-canary-equivalent, HMAC-valid completion. -/
theorem hookless_seal_completeness (s : HooklessSealState)
    (hZero : hooklessSealExit s = 0) :
    s.plannedCount ≥ s.frozenDenominator ∧
    s.astErrors = 0 ∧
    s.pendingCases = 0 ∧
    s.canaryEquivalent = true ∧
    s.sealValid = true := by
  unfold hooklessSealExit at hZero
  split at hZero
  · contradiction
  · rename_i hNotShrink
    split at hZero
    · contradiction
    · rename_i hNoAst
      split at hZero
      · contradiction
      · rename_i hNoPending
        split at hZero
        · contradiction
        · rename_i hCanary
          split at hZero
          · contradiction
          · rename_i hSeal
            refine ⟨Nat.le_of_not_lt hNotShrink, ?_, ?_, ?_, ?_⟩
            · omega
            · omega
            · cases hC : s.canaryEquivalent <;> simp_all
            · cases hS : s.sealValid <;> simp_all

end AutoSkill
