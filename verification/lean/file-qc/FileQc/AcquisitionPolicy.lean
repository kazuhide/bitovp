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

structure RangeSourceIdentity where
  size : Int
  etag : Option String
  versionId : Option String
  deriving FromJson, ToJson

/-- A strong HTTP entity tag encloses one opaque value. -/
def strongRangeEntityTag (value : String) : Bool :=
  match value.toList with
  | '"' :: rest =>
    match rest.reverse with
    | '"' :: contents => contents.all fun c =>
      let code := c.toNat
      code == 0x21 || (0x23 ≤ code && code ≤ 0x7e) || (0x80 ≤ code && code ≤ 0xff)
    | _ => false
  | _ => false

private def ecmaTrimSpace (c : Char) : Bool :=
  let code := c.toNat
  (0x09 ≤ code && code ≤ 0x0d) || (0x2000 ≤ code && code ≤ 0x200a) ||
    ([0x20, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff] : List Nat).contains code

/-- Lean strings contain Unicode scalars. Reject padding, C0, DEL and the S3 null sentinel. -/
def exactRangeVersionId (value : String) : Bool :=
  match value.toList with
  | [] => false
  | first :: rest =>
    value != "null" && !ecmaTrimSpace first && !ecmaTrimSpace (rest.getLastD first) &&
      (first :: rest).all fun c => 0x20 ≤ c.toNat && c.toNat != 0x7f

def maximumSafeRangeSize : Int := 9_007_199_254_740_991

def pinRangeSource (input : RangeSourceIdentity) : Option RangeSourceIdentity :=
  let etag := input.etag.filter strongRangeEntityTag
  let versionId := input.versionId.filter exactRangeVersionId
  if 0 < input.size ∧ input.size ≤ maximumSafeRangeSize ∧ (etag.isSome || versionId.isSome) = true
    then some ⟨input.size, etag, versionId⟩ else none

/-- An admitted source preserves its size and at least one validated input selector. -/
theorem pin_range_source_requires_evidence (input pinned : RangeSourceIdentity)
    (accepted : pinRangeSource input = some pinned) :
    pinned.size = input.size ∧ 0 < pinned.size ∧ pinned.size ≤ maximumSafeRangeSize ∧
    pinned.etag = input.etag.filter strongRangeEntityTag ∧
    pinned.versionId = input.versionId.filter exactRangeVersionId ∧
    (pinned.etag.isSome = true ∨ pinned.versionId.isSome = true) := by
  simp only [pinRangeSource] at accepted
  split at accepted
  · rename_i valid
    cases accepted
    exact ⟨rfl, valid.1, valid.2.1, rfl, rfl, by simpa only [Bool.or_eq_true] using valid.2.2⟩
  · contradiction

theorem unsafe_range_size_refuses_pin (input : RangeSourceIdentity)
    (invalid : input.size ≤ 0 ∨ maximumSafeRangeSize < input.size) :
    pinRangeSource input = none := by
  rcases invalid with below | above
  · simp [pinRangeSource, show ¬ 0 < input.size from by omega]
  · simp [pinRangeSource, show ¬ input.size ≤ maximumSafeRangeSize from by omega]

theorem missing_range_selector_refuses_pin (input : RangeSourceIdentity)
    (noTag : input.etag.filter strongRangeEntityTag = none)
    (noVersion : input.versionId.filter exactRangeVersionId = none) :
    pinRangeSource input = none := by
  simp [pinRangeSource, noTag, noVersion]

end bitovp.FileQc
