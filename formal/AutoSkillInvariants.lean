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

end AutoSkill
