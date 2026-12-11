import FileQc.Types

open Lean

namespace bitovp.FileQc

structure Approval where
  actor : String
  reason : String
  deriving FromJson, ToJson

def Approval.valid (approval : Approval) : Bool :=
  nonblank approval.actor && nonblank approval.reason

inductive ReviewState where
  | OPEN | CONFIRMED | FALSE_POSITIVE
  | WAIVED (approval : Approval)
  deriving FromJson, ToJson

structure Finding where
  id : String
  ruleId : String
  severity : Severity
  ignoredByRegion : Bool
  review : ReviewState
  deriving FromJson, ToJson

inductive Verdict where
  | PASS | PASS_WITH_WARNINGS | NEEDS_REMEDIATION | FAIL
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

def ReviewState.dismissed : ReviewState → Bool
  | .WAIVED approval => approval.valid
  | .FALSE_POSITIVE => true
  | _ => false

def Finding.isActiveFatal (finding : Finding) : Bool :=
  !finding.ignoredByRegion && finding.severity == .FATAL

def Finding.isActiveError (finding : Finding) : Bool :=
  !finding.ignoredByRegion && finding.severity == .ERROR && !finding.review.dismissed

def Finding.isActiveWarning (finding : Finding) : Bool :=
  !finding.ignoredByRegion && finding.severity == .WARN && !finding.review.dismissed

def allActiveErrorsRemediable (findings : List Finding) (remediableRules : List String) : Bool :=
  findings.all fun f => !f.isActiveError || remediableRules.contains f.ruleId

def computeVerdict (findings : List Finding) (remediableRules : List String)
    (remediationEnabled : Bool) : Verdict :=
  if findings.any Finding.isActiveFatal then
    .FAIL
  else if findings.any Finding.isActiveError then
    if remediationEnabled && allActiveErrorsRemediable findings remediableRules then
      .NEEDS_REMEDIATION
    else
      .FAIL
  else if findings.any Finding.isActiveWarning then
    .PASS_WITH_WARNINGS
  else
    .PASS

inductive GateMode where
  | MARK_ONLY | BLOCK_PUBLISH
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

/-- Policy for the findings of a completed, identity-checked QC report. -/
def canPublish (mode : GateMode) (findings : List Finding) (override : Option Approval) : Bool :=
  match mode with
  | .MARK_ONLY => true
  | .BLOCK_PUBLISH =>
    !(findings.any Finding.isActiveFatal) &&
      (!(findings.any Finding.isActiveError) || override.any Approval.valid)

theorem fatal_forces_fail (findings : List Finding) (rules : List String) (enabled : Bool)
    (fatal : findings.any Finding.isActiveFatal = true) :
    computeVerdict findings rules enabled = .FAIL := by
  simp [computeVerdict, fatal]

theorem fatal_never_publishable_under_block_publish (findings : List Finding)
    (override : Option Approval) (fatal : findings.any Finding.isActiveFatal = true) :
    canPublish .BLOCK_PUBLISH findings override = false := by
  simp [canPublish, fatal]

theorem active_fatal_ignores_review (f : Finding) (review : ReviewState) :
    ({ f with review } : Finding).isActiveFatal = f.isActiveFatal := rfl

theorem block_publish_soundness (findings : List Finding) (override : Option Approval)
    (allowed : canPublish .BLOCK_PUBLISH findings override = true) :
    findings.any Finding.isActiveFatal = false ∧
    (findings.any Finding.isActiveError = false ∨ override.any Approval.valid = true) := by
  simpa [canPublish, Bool.and_eq_true, Bool.or_eq_true] using allowed

theorem all_active_errors_remediable_iff (findings : List Finding) (rules : List String) :
    allActiveErrorsRemediable findings rules = true ↔
      ∀ f ∈ findings, f.isActiveError = true → f.ruleId ∈ rules := by
  simp only [allActiveErrorsRemediable, List.all_eq_true, Bool.or_eq_true,
    Bool.not_eq_true', List.contains_iff_mem]
  constructor
  · intro covers f member active
    simpa [active] using covers f member
  · intro covers f member
    cases active : f.isActiveError
    · exact Or.inl rfl
    · exact Or.inr (covers f member active)

theorem needs_remediation_iff_all_active_errors_covered (findings : List Finding)
    (rules : List String) (enabled : Bool) :
    computeVerdict findings rules enabled = .NEEDS_REMEDIATION ↔
      enabled = true ∧ findings.any Finding.isActiveFatal = false ∧
      findings.any Finding.isActiveError = true ∧
      ∀ f ∈ findings, f.isActiveError = true → f.ruleId ∈ rules := by
  by_cases fatal : findings.any Finding.isActiveFatal = true <;>
    by_cases error : findings.any Finding.isActiveError = true <;>
    by_cases warn : findings.any Finding.isActiveWarning = true <;>
    simp [computeVerdict, fatal, error, warn, Bool.and_eq_true, all_active_errors_remediable_iff]

theorem unremediable_error_prevents_auto_remediation (findings : List Finding)
    (rules : List String) (enabled : Bool)
    (hasError : findings.any Finding.isActiveError = true)
    (uncovered : allActiveErrorsRemediable findings rules = false) :
    computeVerdict findings rules enabled = .FAIL := by
  simp [computeVerdict, hasError, uncovered]

theorem blank_waive_is_ineffective (approval : Approval)
    (blank : nonblank approval.actor = false ∨ nonblank approval.reason = false) :
    (ReviewState.WAIVED approval).dismissed = ReviewState.OPEN.dismissed := by
  rcases blank with actor | reason <;> simp [ReviewState.dismissed, Approval.valid, *]

theorem ignored_finding_preserves_verdict (f : Finding) (findings : List Finding)
    (rules : List String) (enabled : Bool) (ignored : f.ignoredByRegion = true) :
    computeVerdict (f :: findings) rules enabled = computeVerdict findings rules enabled := by
  simp [computeVerdict, allActiveErrorsRemediable, Finding.isActiveFatal, Finding.isActiveError,
    Finding.isActiveWarning, ignored]

end bitovp.FileQc
