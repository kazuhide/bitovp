import FileQc.ProvenanceAndRemediation

open Lean

namespace bitovp.FileQc

inductive PublicationPhase where
  | AWAITING_FILE_QC | PROMOTING | PUBLISHED | BLOCKED | CANCELED
  deriving Repr, DecidableEq, FromJson, ToJson

structure FilePublicationIntent where
  encodingJobId : String
  reportId : String
  referenceReportId : String
  expected : QcTargetIdentity
  byteCount : Nat
  destination : StorageTarget
  deriving FromJson, ToJson

inductive StagedReportStatus where
  | PENDING | STAGING | PROBING | ANALYZING | EVALUATING | FINISHED | ERROR | CANCELED
  deriving Repr, DecidableEq, FromJson, ToJson

structure StagedReportReceipt where
  encodingJobId : String
  referenceReportId : String
  byteCount : Nat
  status : StagedReportStatus
  measuredVerdict : Verdict
  requiredEvidenceComplete : Bool
  report : CompletedQc
  deriving FromJson, ToJson

structure PromotionInput where
  phase : PublicationPhase
  ownsLease : Bool
  cancelPending : Bool
  resetPending : Bool
  intent : FilePublicationIntent
  receipt : Option StagedReportReceipt
  deriving FromJson, ToJson

def publicationStagingKey (key : String) : Bool :=
  key.startsWith "bitovp-file-qc-staging/"

/-- Two separately admitted publications cannot assign the same key to opposite roles. -/
theorem publication_key_roles_are_disjoint (staging delivery : String)
    (stage : publicationStagingKey staging = true)
    (deliver : publicationStagingKey delivery = false) : staging ≠ delivery := by
  intro same
  rw [same, deliver] at stage
  cases stage

def FilePublicationIntent.valid (intent : FilePublicationIntent) : Bool :=
  [intent.encodingJobId, intent.reportId, intent.referenceReportId].all nonblank &&
    intent.expected.valid && intent.destination.valid &&
    decide (0 < intent.byteCount ∧ intent.expected.orgId = intent.destination.orgId) &&
    publicationStagingKey intent.expected.key && !publicationStagingKey intent.destination.object.key

def StagedReportReceipt.permits (receipt : StagedReportReceipt) (intent : FilePublicationIntent) : Bool :=
  decide (receipt.status = .FINISHED ∧ receipt.encodingJobId = intent.encodingJobId ∧
    receipt.report.reportId = intent.reportId ∧ receipt.referenceReportId = intent.referenceReportId ∧
    receipt.byteCount = intent.byteCount) &&
    receipt.requiredEvidenceComplete &&
    decide (receipt.measuredVerdict = .PASS ∨ receipt.measuredVerdict = .PASS_WITH_WARNINGS) &&
    !(receipt.report.findings.any fun finding => finding.severity == .FATAL) &&
    allowsPublication .BLOCK_PUBLISH intent.expected (some receipt.report) none

/-- A database transition may grant permission to create the final object only while
the current lease owns the same waiting row and both competing operations are clear. -/
def mayBeginFilePromotion (input : PromotionInput) : Bool :=
  decide (input.phase = .AWAITING_FILE_QC) && input.ownsLease &&
    !input.cancelPending && !input.resetPending && input.intent.valid &&
    input.receipt.any (·.permits input.intent)

theorem cancel_or_reset_prevents_promotion (input : PromotionInput)
    (interrupted : input.cancelPending = true ∨ input.resetPending = true) :
    mayBeginFilePromotion input = false := by
  rcases interrupted with canceled | resetting <;> simp [mayBeginFilePromotion, *]

theorem promotion_requires_bound_staged_report (input : PromotionInput)
    (allowed : mayBeginFilePromotion input = true) :
    ∃ receipt, input.receipt = some receipt ∧
      receipt.status = .FINISHED ∧
      receipt.encodingJobId = input.intent.encodingJobId ∧
      receipt.referenceReportId = input.intent.referenceReportId ∧
      receipt.report.reportId = input.intent.reportId ∧ receipt.report.target = input.intent.expected ∧
      receipt.requiredEvidenceComplete = true := by
  cases h : input.receipt with
  | none => simp [mayBeginFilePromotion, h] at allowed
  | some receipt =>
    simp [mayBeginFilePromotion, h, StagedReportReceipt.permits, Bool.and_eq_true] at allowed
    obtain ⟨_, witnessed⟩ := allowed
    obtain ⟨⟨⟨⟨identity, coverage⟩, _⟩, _⟩, findings⟩ := witnessed
    obtain ⟨report, same, _, _, bound, _⟩ :=
      block_publish_requires_bound_report _ _ _ findings
    cases same
    exact ⟨receipt, rfl, identity.1, identity.2.1, identity.2.2.2.1, identity.2.2.1, bound, coverage⟩

theorem fatal_prevents_promotion (input : PromotionInput) (receipt : StagedReportReceipt)
    (observed : input.receipt = some receipt)
    (fatal : (receipt.report.findings.any fun finding => finding.severity == .FATAL) = true) :
    mayBeginFilePromotion input = false := by
  simp [mayBeginFilePromotion, StagedReportReceipt.permits, observed, fatal]

structure DeliveredObjectReceipt where
  ownerJobId : String
  object : ObjectAddress
  objectVersion : String
  sha256 : String
  byteCount : Nat
  deriving FromJson, ToJson

structure CompletePublicationInput where
  phase : PublicationPhase
  ownsLease : Bool
  intent : FilePublicationIntent
  receipt : Option DeliveredObjectReceipt
  deriving FromJson, ToJson

/-- The receipt is obtained by reading the version fixed at the destination after
create-only transfer or recovery, including the version's owner metadata. -/
def mayCompleteFilePublication (input : CompletePublicationInput) : Bool :=
  decide (input.phase = .PROMOTING) && input.ownsLease && input.intent.valid &&
    input.receipt.any fun receipt =>
      nonblank receipt.objectVersion &&
      decide (receipt.objectVersion ≠ "null" ∧ receipt.ownerJobId = input.intent.encodingJobId ∧
        receipt.object = input.intent.destination.object ∧
        receipt.sha256 = input.intent.expected.sha256 ∧ receipt.byteCount = input.intent.byteCount)

theorem publication_requires_fenced_lease (input : CompletePublicationInput)
    (allowed : mayCompleteFilePublication input = true) :
    input.phase = .PROMOTING ∧ input.ownsLease = true := by
  simp [mayCompleteFilePublication, Bool.and_eq_true] at allowed
  exact allowed.1.1

theorem same_size_without_content_and_ownership_never_publishes
    (input : CompletePublicationInput) (receipt : DeliveredObjectReceipt)
    (observed : input.receipt = some receipt)
    (wrong : receipt.sha256 ≠ input.intent.expected.sha256 ∨
      receipt.ownerJobId ≠ input.intent.encodingJobId) :
    mayCompleteFilePublication input = false := by
  rcases wrong with hash | owner <;> simp [mayCompleteFilePublication, *]

structure FirstPublicationConflictInput where
  firstCreateTokenSha256 : String
  storedFirstCreateTokenSha256 : Option String
  intentSha256 : String
  storedIntentSha256 : String
  observedVersionId : Option String
  deriving FromJson, ToJson

def trimConflictVersion (value : String) : String :=
  String.ofList ((value.toList.dropWhile isFileQcWhitespace).reverse.dropWhile
    isFileQcWhitespace).reverse

def isNamedConflictVersion (value : String) : Bool :=
  let named := trimConflictVersion value
  decide (named ≠ "" ∧ named ≠ "null" ∧ value.utf8ByteSize ≤ 1024)

/-- Decide using evidence from the live, locked promotion. The worker and storage
adapter supply the typed first-create conflict and exact occupied destination. -/
def mayRejectFirstPublicationConflict (input : FirstPublicationConflictInput) : Bool :=
  decide (input.storedFirstCreateTokenSha256 = some input.firstCreateTokenSha256) &&
    decide (input.storedIntentSha256 = input.intentSha256) &&
    input.observedVersionId.any isNamedConflictVersion

theorem missing_or_wrong_prepared_token_prevents_conflict_block
    (input : FirstPublicationConflictInput)
    (wrong : input.storedFirstCreateTokenSha256 ≠ some input.firstCreateTokenSha256) :
    mayRejectFirstPublicationConflict input = false := by
  simp [mayRejectFirstPublicationConflict, wrong]

theorem changed_intent_prevents_conflict_block (input : FirstPublicationConflictInput)
    (changed : input.storedIntentSha256 ≠ input.intentSha256) :
    mayRejectFirstPublicationConflict input = false := by
  simp [mayRejectFirstPublicationConflict, changed]

theorem absent_version_prevents_conflict_block (input : FirstPublicationConflictInput)
    (missing : input.observedVersionId = none) :
    mayRejectFirstPublicationConflict input = false := by
  simp [mayRejectFirstPublicationConflict, missing]

theorem unversioned_or_overlong_evidence_prevents_conflict_block
    (input : FirstPublicationConflictInput) (version : String)
    (observed : input.observedVersionId = some version)
    (invalid : trimConflictVersion version = "" ∨ trimConflictVersion version = "null" ∨
      1024 < version.utf8ByteSize) :
    mayRejectFirstPublicationConflict input = false := by
  rcases invalid with blank | sentinel | overlong
  · simp [mayRejectFirstPublicationConflict, observed, isNamedConflictVersion, blank]
  · simp [mayRejectFirstPublicationConflict, observed, isNamedConflictVersion, sentinel]
  · simp [mayRejectFirstPublicationConflict, observed, isNamedConflictVersion,
      Nat.not_le_of_gt overlong]

end bitovp.FileQc
