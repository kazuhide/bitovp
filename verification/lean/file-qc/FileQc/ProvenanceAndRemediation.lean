import FileQc.VerdictAndGate

open Lean

namespace bitovp.FileQc

/-- Storage namespace resolves credential and endpoint aliases before comparison. -/
structure ObjectAddress where
  namespaceId : String
  bucket : String
  key : String
  deriving Repr, DecidableEq, FromJson, ToJson

structure QcTargetIdentity where
  orgId : String
  credentialId : String
  namespaceId : String
  bucket : String
  key : String
  objectVersion : String
  sha256 : String
  profileDigest : String
  algorithmVersion : String
  deriving Repr, DecidableEq, FromJson, ToJson

def QcTargetIdentity.address (target : QcTargetIdentity) : ObjectAddress :=
  ⟨target.namespaceId, target.bucket, target.key⟩

def isSha256 (digest : String) : Bool :=
  digest.utf8ByteSize == 64 &&
    digest.toList.all (fun c => ('0' ≤ c && c ≤ '9') || ('a' ≤ c && c ≤ 'f'))

def QcTargetIdentity.valid (target : QcTargetIdentity) : Bool :=
  [target.orgId, target.credentialId, target.namespaceId, target.bucket, target.key,
    target.objectVersion, target.algorithmVersion].all nonblank &&
    isSha256 target.sha256 && isSha256 target.profileDigest

def certValid (expected observed : QcTargetIdentity) : Bool :=
  expected.valid && decide (observed = expected)

theorem publish_cert_requires_exact_identity (expected observed : QcTargetIdentity)
    (accepted : certValid expected observed = true) :
    observed = expected := by
  simp [certValid, Bool.and_eq_true] at accepted
  exact accepted.2

structure CompletedQc where
  reportId : String
  direction : Direction
  target : QcTargetIdentity
  findings : List Finding
  deriving FromJson, ToJson

structure ReportOverride where
  reportId : String
  approval : Approval
  deriving FromJson, ToJson

def ReportOverride.forReport (override : Option ReportOverride) (reportId : String) : Option Approval :=
  override.bind fun entry => if entry.reportId == reportId then some entry.approval else none

def allowsPublication (mode : GateMode) (expected : QcTargetIdentity)
    (report : Option CompletedQc) (override : Option ReportOverride) : Bool :=
  match mode with
  | .MARK_ONLY => true
  | .BLOCK_PUBLISH => report.any fun qc =>
    nonblank qc.reportId && decide (qc.direction = .OUTPUT) && certValid expected qc.target &&
      canPublish mode qc.findings (ReportOverride.forReport override qc.reportId)

theorem block_publish_requires_bound_report (expected : QcTargetIdentity)
    (report : Option CompletedQc) (override : Option ReportOverride)
    (allowed : allowsPublication .BLOCK_PUBLISH expected report override = true) :
    ∃ qc, report = some qc ∧ nonblank qc.reportId = true ∧ qc.direction = .OUTPUT ∧ qc.target = expected ∧
      canPublish .BLOCK_PUBLISH qc.findings (ReportOverride.forReport override qc.reportId) = true := by
  cases report with
  | none => simp [allowsPublication] at allowed
  | some qc =>
    simp [allowsPublication, Bool.and_eq_true] at allowed
    exact ⟨qc, rfl, allowed.1.1.1, allowed.1.1.2,
      publish_cert_requires_exact_identity _ _ allowed.1.2, allowed.2⟩

theorem override_for_other_report_is_ineffective (override : ReportOverride) (reportId : String)
    (different : override.reportId ≠ reportId) :
    ReportOverride.forReport (some override) reportId = none := by
  simp [ReportOverride.forReport, different]

structure StorageTarget where
  orgId : String
  credentialId : String
  object : ObjectAddress
  deriving FromJson, ToJson

def StorageTarget.valid (target : StorageTarget) : Bool :=
  [target.orgId, target.credentialId, target.object.namespaceId,
    target.object.bucket, target.object.key].all nonblank

structure RemediationStep where
  source : StorageTarget
  destination : StorageTarget
  validationDirection : Direction
  attempt : Nat
  maxAttempts : Nat
  deriving FromJson, ToJson

def admitRemediation (step : RemediationStep) : Bool :=
  step.source.valid && step.destination.valid && step.source.orgId == step.destination.orgId &&
    decide (step.source.object ≠ step.destination.object ∧ step.attempt < step.maxAttempts)

def nextAttempt (step : RemediationStep) : Option Nat :=
  if admitRemediation step then some (step.attempt + 1) else none

def postQcVerdict (findings : List Finding) : Verdict :=
  computeVerdict (findings.map fun finding => { finding with review := .OPEN }) [] false

/-- The expected QC target describes the stored result after its version and digest are known. -/
def remediationOutputPasses (step : RemediationStep) (output : QcTargetIdentity)
    (postQc : Option CompletedQc) : Bool :=
  admitRemediation step &&
    output.orgId == step.destination.orgId &&
    output.credentialId == step.destination.credentialId &&
    decide (output.address = step.destination.object) &&
    postQc.any fun qc =>
      nonblank qc.reportId && decide (qc.direction = step.validationDirection) && certValid output qc.target &&
      decide (postQcVerdict qc.findings = .PASS)

theorem remediation_destination_distinct_from_source (step : RemediationStep)
    (admitted : admitRemediation step = true) :
    step.source.object ≠ step.destination.object := by
  simp [admitRemediation, Bool.and_eq_true] at admitted
  exact admitted.2.1

theorem remediation_output_requires_matching_post_qc (step : RemediationStep)
    (output : QcTargetIdentity) (postQc : Option CompletedQc)
    (accepted : remediationOutputPasses step output postQc = true) :
    output.address = step.destination.object ∧
    ∃ qc, postQc = some qc ∧ qc.direction = step.validationDirection ∧ qc.target = output ∧
      postQcVerdict qc.findings = .PASS := by
  cases postQc with
  | none => simp [remediationOutputPasses] at accepted
  | some qc =>
    simp [remediationOutputPasses, Bool.and_eq_true, beq_iff_eq] at accepted
    exact ⟨accepted.1.2, qc, rfl, accepted.2.1.1.2,
      publish_cert_requires_exact_identity _ _ accepted.2.1.2, accepted.2.2⟩

/-- Counted attempt admission stops at the limit. External capacity waits can continue. -/
theorem remediation_terminates (step : RemediationStep) (limit : step.maxAttempts ≤ step.attempt) :
    nextAttempt step = none := by
  simp [nextAttempt, admitRemediation, Nat.not_lt.mpr limit]

theorem remaining_attempts_decrease (step : RemediationStep) (next : Nat)
    (accepted : nextAttempt step = some next) :
    step.maxAttempts - next < step.maxAttempts - step.attempt := by
  cases admitted : admitRemediation step
  · simp [nextAttempt, admitted] at accepted
  · simp [nextAttempt, admitted] at accepted
    simp [admitRemediation, Bool.and_eq_true] at admitted
    have bound := admitted.2.2
    omega

structure RemediationAttemptCounts where
  attempts : Nat
  recoveryAttempts : Nat
  deriving FromJson, ToJson

structure RemediationAttemptReservation where
  attempts : Nat
  recoveryAttempts : Nat
  dstSha256 : Option String
  deriving DecidableEq, FromJson, ToJson

structure RemediationCapacityInput where
  current : RemediationAttemptReservation
  maxAttempts : Nat
  canceled : Bool
  hasValidation : Bool
  error : String
  /-- The worker supplies the original reservation only for a known pre-render refusal. -/
  waitForCapacity : Option RemediationAttemptReservation
  deriving FromJson, ToJson

def remediationRecoveryAttemptLimit : Nat := 3

def reserveRemediationRenderAttempt (attempts maxAttempts : Nat) : Option Nat :=
  if attempts < maxAttempts then some (attempts + 1) else none

def reserveRemediationAttempt (current : RemediationAttemptReservation) (maxAttempts : Nat) :
    Option RemediationAttemptCounts :=
  match current.dstSha256 with
  | none => (reserveRemediationRenderAttempt current.attempts maxAttempts).map
      fun next => ⟨next, current.recoveryAttempts⟩
  | some _ =>
    if current.recoveryAttempts < remediationRecoveryAttemptLimit then
      some ⟨current.attempts, current.recoveryAttempts + 1⟩
    else none

def RemediationCapacityInput.matches (input : RemediationCapacityInput) : Bool :=
  !input.canceled && !input.hasValidation &&
    (input.error == "FILE_QC_SCRATCH_FULL" ||
      input.error == "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE") &&
    decide (input.waitForCapacity = some input.current)

/-- The caller first establishes the live matching lease under the tenant's row lock. -/
def refundRemediationCapacityWait (input : RemediationCapacityInput) :
    Option RemediationAttemptCounts :=
  if input.matches then
    match input.current.dstSha256 with
    | none =>
      if 0 < input.current.attempts then
        some ⟨input.current.attempts - 1, input.current.recoveryAttempts⟩
      else none
    | some _ =>
      if 0 < input.current.recoveryAttempts ∧ input.current.attempts < input.maxAttempts then
        some ⟨input.current.attempts, input.current.recoveryAttempts - 1⟩
      else none
  else none

theorem reserved_remediation_render_is_bounded {attempts maxAttempts next : Nat}
    (reserved : reserveRemediationRenderAttempt attempts maxAttempts = some next) :
    next = attempts + 1 ∧ next ≤ maxAttempts := by
  unfold reserveRemediationRenderAttempt at reserved
  split at reserved <;> simp_all <;> omega

theorem counted_remediation_retry_is_bounded (current : RemediationAttemptReservation)
    (maxAttempts : Nat) (next : RemediationAttemptCounts)
    (renderBound : current.attempts ≤ maxAttempts)
    (recoveryBound : current.recoveryAttempts ≤ remediationRecoveryAttemptLimit)
    (reserved : reserveRemediationAttempt current maxAttempts = some next) :
    next.attempts ≤ maxAttempts ∧ next.recoveryAttempts ≤ remediationRecoveryAttemptLimit ∧
      next.attempts + next.recoveryAttempts = current.attempts + current.recoveryAttempts + 1 := by
  cases digest : current.dstSha256 with
  | none =>
    cases render : reserveRemediationRenderAttempt current.attempts maxAttempts with
    | none => simp [reserveRemediationAttempt, digest, render] at reserved
    | some count =>
      have bound := reserved_remediation_render_is_bounded render
      simp [reserveRemediationAttempt, digest, render] at reserved
      subst next
      exact ⟨bound.2, recoveryBound, by simp [bound.1]; omega⟩
  | some _ =>
    by_cases recovery : current.recoveryAttempts < remediationRecoveryAttemptLimit
    · simp [reserveRemediationAttempt, digest, recovery] at reserved
      subst next
      exact ⟨renderBound, Nat.succ_le_of_lt recovery, (Nat.add_assoc _ _ _).symm⟩
    · simp [reserveRemediationAttempt, digest, recovery] at reserved

theorem remediation_capacity_refund_requires_matched_refusal (input : RemediationCapacityInput)
    (next : RemediationAttemptCounts)
    (refunded : refundRemediationCapacityWait input = some next) :
    input.canceled = false ∧ input.hasValidation = false ∧
    (input.error = "FILE_QC_SCRATCH_FULL" ∨
      input.error = "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE") ∧
    input.waitForCapacity = some input.current := by
  cases matched : input.matches
  · simp [refundRemediationCapacityWait, matched] at refunded
  · simpa [RemediationCapacityInput.matches, Bool.and_eq_true, Bool.or_eq_true,
      beq_iff_eq, and_assoc] using matched

theorem remediation_capacity_refund_returns_exactly_one_reservation (input : RemediationCapacityInput)
    (next : RemediationAttemptCounts)
    (refunded : refundRemediationCapacityWait input = some next) :
    (input.current.dstSha256 = none ∧ next.attempts + 1 = input.current.attempts ∧
      next.recoveryAttempts = input.current.recoveryAttempts) ∨
    (input.current.dstSha256 ≠ none ∧ next.recoveryAttempts + 1 = input.current.recoveryAttempts ∧
      next.attempts = input.current.attempts ∧ input.current.attempts < input.maxAttempts) := by
  cases matched : input.matches
  · simp [refundRemediationCapacityWait, matched] at refunded
  · cases digest : input.current.dstSha256 with
    | none =>
      by_cases charge : 0 < input.current.attempts
      · simp [refundRemediationCapacityWait, matched, digest, charge] at refunded
        subst next
        exact Or.inl ⟨rfl, Nat.sub_add_cancel (Nat.succ_le_of_lt charge), rfl⟩
      · simp [refundRemediationCapacityWait, matched, digest, charge] at refunded
    | some _ =>
      by_cases charge : 0 < input.current.recoveryAttempts ∧ input.current.attempts < input.maxAttempts
      · simp [refundRemediationCapacityWait, matched, digest, charge] at refunded
        subst next
        exact Or.inr ⟨by simp, Nat.sub_add_cancel (Nat.succ_le_of_lt charge.1), rfl, charge.2⟩
      · simp [refundRemediationCapacityWait, matched, digest, charge] at refunded

/-- Re-admission after a refund restores the previous exact counters.
Actual counted attempts remain bounded. -/
theorem remediation_capacity_refund_then_reserve (input : RemediationCapacityInput)
    (next : RemediationAttemptCounts)
    (renderBound : input.current.attempts ≤ input.maxAttempts)
    (recoveryBound : input.current.recoveryAttempts ≤ remediationRecoveryAttemptLimit)
    (refunded : refundRemediationCapacityWait input = some next) :
    reserveRemediationAttempt ⟨next.attempts, next.recoveryAttempts, input.current.dstSha256⟩
      input.maxAttempts = some ⟨input.current.attempts, input.current.recoveryAttempts⟩ := by
  rcases remediation_capacity_refund_returns_exactly_one_reservation input next refunded with
    ⟨digest, render, recovery⟩ | ⟨digest, recovery, render, _⟩
  · have below : next.attempts < input.maxAttempts := by omega
    simp [reserveRemediationAttempt, digest, reserveRemediationRenderAttempt, below, render, recovery]
  · have below : next.recoveryAttempts < remediationRecoveryAttemptLimit := by omega
    cases tag : input.current.dstSha256 with
    | none => exact (digest tag).elim
    | some _ => simp [reserveRemediationAttempt, below, render, recovery]

end bitovp.FileQc
