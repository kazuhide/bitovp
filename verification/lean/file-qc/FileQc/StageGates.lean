import Lean.Data.Json

open Lean

namespace bitovp.FileQc

/-- Checks from one immutable report. The admission transaction binds the
    selected object, tenant, current storage version and job separately. -/
structure StageGateEvidence where
  full : Bool
  finished : Bool
  failed : Bool
  versioned : Bool
  current : Bool
  complete : Bool
  openWarning : Bool
  deriving FromJson, ToJson

inductive StageGateDecision where
  | INSPECTION_ONLY | FAILED | INCOMPLETE | UNVERSIONED | OUTDATED
  | EVIDENCE_MISSING | REVIEW_REQUIRED | PASSED
  deriving Repr, DecidableEq, FromJson, ToJson

def stageGateDecision (e : StageGateEvidence) : StageGateDecision :=
  if !e.full then .INSPECTION_ONLY
  else if e.failed then .FAILED
  else if !e.finished then .INCOMPLETE
  else if !e.versioned then .UNVERSIONED
  else if !e.current then .OUTDATED
  else if !e.complete then .EVIDENCE_MISSING
  else if e.openWarning then .REVIEW_REQUIRED
  else .PASSED

theorem stage_gate_passed_iff (e : StageGateEvidence) :
    stageGateDecision e = .PASSED ↔
    e.full = true ∧ e.failed = false ∧ e.finished = true ∧
    e.versioned = true ∧ e.current = true ∧ e.complete = true ∧ e.openWarning = false := by
  unfold stageGateDecision
  repeat first | split | simp_all

/-- Never infer coverage from the subset of reports that happened to arrive. -/
def requiredStagesPassed (required : List String) (evidence : String → Option StageGateEvidence) : Bool :=
  !required.isEmpty && required.all fun id =>
    (evidence id).any fun report => decide (stageGateDecision report = .PASSED)

theorem required_stage_must_exist_and_pass (required : List String)
    (evidence : String → Option StageGateEvidence) (id : String)
    (mem : id ∈ required) (passed : requiredStagesPassed required evidence = true) :
    ∃ report, evidence id = some report ∧ stageGateDecision report = .PASSED := by
  simp only [requiredStagesPassed, Bool.and_eq_true, List.all_eq_true] at passed
  have h := passed.2 id mem
  cases he : evidence id <;> simp_all

structure PromotionReview where
  input : StageGateDecision
  output : StageGateDecision
  bindingsMatch : Bool
  deriving FromJson, ToJson

def promotionReadiness (r : PromotionReview) : String :=
  if !r.bindingsMatch then "BLOCK"
  else match r.input, r.output with
  | .PASSED, .PASSED => "READY"
  | .PASSED, .REVIEW_REQUIRED | .REVIEW_REQUIRED, .PASSED
  | .REVIEW_REQUIRED, .REVIEW_REQUIRED => "WAIT"
  | _, _ => "BLOCK"

theorem promotion_ready_iff (r : PromotionReview) :
    promotionReadiness r = "READY" ↔
    r.bindingsMatch = true ∧ r.input = .PASSED ∧ r.output = .PASSED := by
  rcases r with ⟨i,o,b⟩
  cases b <;> cases i <;> cases o <;> decide

theorem review_holds_but_does_not_reject (r : PromotionReview) :
    promotionReadiness r = "WAIT" ↔
    r.bindingsMatch = true ∧
    (r.input = .PASSED ∨ r.input = .REVIEW_REQUIRED) ∧
    (r.output = .PASSED ∨ r.output = .REVIEW_REQUIRED) ∧
    (r.input = .REVIEW_REQUIRED ∨ r.output = .REVIEW_REQUIRED) := by
  rcases r with ⟨i,o,b⟩
  cases b <;> cases i <;> cases o <;> decide

structure WarningReview where
  documented : Bool
  waivedOrFalsePositive : Bool
  confirmed : Bool
  intake : Bool
  intentional : Bool
  eligibleInterval : Bool
  deriving FromJson, ToJson

def warningAccepted (r : WarningReview) : Bool :=
  r.documented && (r.waivedOrFalsePositive ||
    (r.confirmed && r.intake && r.intentional && r.eligibleInterval))

theorem intent_requires_documented_intake (r : WarningReview)
    (noOverride : r.waivedOrFalsePositive = false) :
    warningAccepted r = true ↔ r.documented = true ∧
      r.confirmed = true ∧ r.intake = true ∧ r.intentional = true ∧
      r.eligibleInterval = true := by
  simp [warningAccepted, noOverride, and_assoc]

theorem review_never_clears_failure (e : StageGateEvidence)
    (failed : e.failed = true) (r : WarningReview) :
    stageGateDecision {e with openWarning := !(warningAccepted r)} ≠ .PASSED := by
  intro h
  have nope := (stage_gate_passed_iff _).mp h
  simp [failed] at nope

end bitovp.FileQc
