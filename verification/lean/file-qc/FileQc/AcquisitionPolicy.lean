import FileQc.Types

open Lean

namespace bitovp.FileQc

inductive AcquisitionMode where
  | AUTO | FAST_STRUCTURAL | SAMPLED_RANGE | LOCAL_FULL_PASS | CLOUD_SAME_REGION
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

inductive AcquisitionScope where
  | STRUCTURAL | SAMPLED | FULL
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

inductive StoragePlacement where
  | LOCAL_OR_SAME_REGION | REMOTE_CLOUD | UNKNOWN
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

inductive StructuralState where
  | NOT_CHECKED | ACCEPTED | BLOCKING_FAILURE | INCONCLUSIVE
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

inductive AcquisitionDecision where
  | PROBE_STRUCTURE | FAST_STRUCTURAL | SAMPLED_RANGE | LOCAL_FULL_PASS | CLOUD_SAME_REGION
  | STOP_STRUCTURAL_FAILURE | NEEDS_MORE_EVIDENCE
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

structure AcquisitionPolicyInput where
  requested : AcquisitionMode
  required : AcquisitionScope
  placement : StoragePlacement
  structuralState : StructuralState
  rangeQualified : Bool
  sameRegionWorkerQualified : Bool
  wholeTransferAllowed : Bool
  deriving Repr, FromJson, ToJson

private def chooseWholeObject (input : AcquisitionPolicyInput) : AcquisitionDecision :=
  if input.placement = .REMOTE_CLOUD ∧ input.sameRegionWorkerQualified = true then .CLOUD_SAME_REGION
  else if input.wholeTransferAllowed then .LOCAL_FULL_PASS
  else .NEEDS_MORE_EVIDENCE

def chooseAcquisition (input : AcquisitionPolicyInput) : AcquisitionDecision :=
  if input.structuralState = .BLOCKING_FAILURE then .STOP_STRUCTURAL_FAILURE
  else if input.structuralState = .NOT_CHECKED ∧ input.rangeQualified = true then .PROBE_STRUCTURE
  else
    let structuralEvidence := input.structuralState = .ACCEPTED ∧ input.rangeQualified = true
    match input.requested with
    | .AUTO =>
      match input.required with
      | .STRUCTURAL => if structuralEvidence then .FAST_STRUCTURAL else chooseWholeObject input
      | .SAMPLED => if structuralEvidence then .SAMPLED_RANGE else chooseWholeObject input
      | .FULL => chooseWholeObject input
    | .FAST_STRUCTURAL =>
      if structuralEvidence ∧ input.required = .STRUCTURAL then .FAST_STRUCTURAL
      else .NEEDS_MORE_EVIDENCE
    | .SAMPLED_RANGE =>
      if structuralEvidence ∧ input.required ≠ .FULL then .SAMPLED_RANGE
      else .NEEDS_MORE_EVIDENCE
    | .LOCAL_FULL_PASS =>
      if input.wholeTransferAllowed then .LOCAL_FULL_PASS else .NEEDS_MORE_EVIDENCE
    | .CLOUD_SAME_REGION =>
      if input.sameRegionWorkerQualified then .CLOUD_SAME_REGION else .NEEDS_MORE_EVIDENCE

structure AcquisitionReceipt where
  scope : Option AcquisitionScope
  completed : Bool
  matchesSource : Bool
  mandatoryFactsMeasured : Bool
  deriving Repr, FromJson, ToJson

structure AcquisitionEvidenceInput where
  required : AcquisitionScope
  receipt : AcquisitionReceipt
  deriving Repr, FromJson, ToJson

def scopeCovers : AcquisitionScope → AcquisitionScope → Bool
  | .FULL, _ | .SAMPLED, .SAMPLED | .SAMPLED, .STRUCTURAL | .STRUCTURAL, .STRUCTURAL => true
  | _, _ => false

def mayAcceptAcquisitionEvidence (input : AcquisitionEvidenceInput) : Bool :=
  let r := input.receipt
  r.completed && r.matchesSource && r.mandatoryFactsMeasured &&
    r.scope.any (scopeCovers · input.required)

theorem tier0_failure_short_circuits (input : AcquisitionPolicyInput)
    (rejected : input.structuralState = .BLOCKING_FAILURE) :
    chooseAcquisition input = .STOP_STRUCTURAL_FAILURE := by
  simp [chooseAcquisition, rejected]

theorem qualified_range_preflight_runs_first (input : AcquisitionPolicyInput)
    (pending : input.structuralState = .NOT_CHECKED) (qualified : input.rangeQualified = true) :
    chooseAcquisition input = .PROBE_STRUCTURE := by
  simp [chooseAcquisition, pending, qualified]

theorem partial_scan_never_passes_full_rule (receipt : AcquisitionReceipt)
    (partialScope : receipt.scope ≠ some .FULL) :
    mayAcceptAcquisitionEvidence { required := .FULL, receipt } = false := by
  cases h : receipt.scope with
  | none => simp [mayAcceptAcquisitionEvidence, h]
  | some scope =>
    cases scope <;> simp_all [mayAcceptAcquisitionEvidence, scopeCovers]

theorem incomplete_or_different_object_never_passes (input : AcquisitionEvidenceInput)
    (unattested : input.receipt.completed = false ∨ input.receipt.matchesSource = false) :
    mayAcceptAcquisitionEvidence input = false := by
  rcases unattested with completed | wrongSource
  · simp [mayAcceptAcquisitionEvidence, completed]
  · simp [mayAcceptAcquisitionEvidence, wrongSource]

theorem missing_mandatory_fact_never_passes (input : AcquisitionEvidenceInput)
    (missing : input.receipt.mandatoryFactsMeasured = false) :
    mayAcceptAcquisitionEvidence input = false := by
  simp [mayAcceptAcquisitionEvidence, missing]

theorem remote_cloud_prefers_same_region_over_wan_full (input : AcquisitionPolicyInput)
    (automatic : input.requested = .AUTO) (full : input.required = .FULL)
    (remote : input.placement = .REMOTE_CLOUD) (worker : input.sameRegionWorkerQualified = true)
    (preflight : input.structuralState = .ACCEPTED ∨ input.structuralState = .INCONCLUSIVE) :
    chooseAcquisition input = .CLOUD_SAME_REGION := by
  rcases preflight with accepted | inconclusive
  · simp [chooseAcquisition, chooseWholeObject, automatic, full, remote, worker, accepted]
  · simp [chooseAcquisition, chooseWholeObject, automatic, full, remote, worker, inconclusive]

end bitovp.FileQc
