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

end bitovp.FileQc
