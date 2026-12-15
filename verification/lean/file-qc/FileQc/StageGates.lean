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

end bitovp.FileQc
