import FileQc.IgnoreRegions
import FileQc.ProvenanceAndRemediation
import FileQc.Profiles

open Lean

namespace bitovp.FileQc

structure KnownIntakeFinding where
  ruleId : String
  streamId : String
  interval : Interval
  confirmedIntentional : Bool
  deriving FromJson, ToJson

structure ReferenceBinding where
  reportId : String
  target : QcTargetIdentity
  deriving FromJson, ToJson

structure ReferenceReport where
  reportId : String
  target : QcTargetIdentity
  direction : Direction
  findings : List KnownIntakeFinding
  deriving FromJson, ToJson

structure OutputFinding where
  ruleId : String
  severity : Severity
  /-- Output interval mapped to the established intake comparison timeline. -/
  interval : Interval
  referenceStreamId : Option String
  deriving FromJson, ToJson

structure ReferenceComparison where
  profile : StandardProfile
  outputReportId : String
  outputOrgId : String
  timelineAligned : Bool
  expectedIntake : Option ReferenceBinding
  intake : Option ReferenceReport
  output : OutputFinding
  deriving FromJson, ToJson

structure ReferenceDecision where
  originalSeverity : Severity
  effectiveSeverity : Severity
  matchedIntakeReportId : Option String
  deriving FromJson, ToJson

def canCompareContentRule (ruleId : String) : Bool :=
  ruleId == "VIDEO_BLACK_FRAME" || ruleId == "AUDIO_SILENCE"

def canDowngradeSeverity (severity : Severity) : Bool :=
  match severity with
  | .WARN | .ERROR => true
  | _ => false

/-- A report is supplied only from the completed report store. Time and stream mapping is
qualified by the adapter before it supplies `timelineAligned` and `referenceStreamId`. -/
def ReferenceComparison.validReference (comparison : ReferenceComparison) : Option ReferenceReport := do
  let expected ← comparison.expectedIntake
  let report ← comparison.intake
  if (profileChecks comparison.profile .OUTPUT).compareKnownIntakeFindings &&
      comparison.timelineAligned &&
      nonblank comparison.outputReportId && nonblank report.reportId &&
      report.reportId != comparison.outputReportId &&
      report.reportId == expected.reportId &&
      report.direction == .INTAKE &&
      comparison.outputOrgId == expected.target.orgId &&
      certValid expected.target report.target then
    some report
  else
    none

def matchingInput (output : OutputFinding) (referenceStream : String)
    (intake : KnownIntakeFinding) : Bool :=
  intake.confirmedIntentional && intake.ruleId == output.ruleId && intake.streamId == referenceStream

def matchedIntake (comparison : ReferenceComparison) : Option String := do
  let reference ← comparison.validReference
  let stream ← comparison.output.referenceStreamId
  let output := comparison.output
  let cuts := (reference.findings.filter (matchingInput output stream)).map KnownIntakeFinding.interval
  if canCompareContentRule output.ruleId && canDowngradeSeverity output.severity &&
      nonblank stream && decide (output.interval.startMs < output.interval.endMs) &&
      (subtractIntervals output.interval cuts).isEmpty then
    some reference.reportId
  else
    none

def diffAgainstReference (comparison : ReferenceComparison) : ReferenceDecision :=
  let matched := matchedIntake comparison
  { originalSeverity := comparison.output.severity
    effectiveSeverity := if matched.isSome then .INFO else comparison.output.severity
    matchedIntakeReportId := matched }

theorem fatal_is_never_downgraded (comparison : ReferenceComparison)
    (fatal : comparison.output.severity = .FATAL) :
    (diffAgainstReference comparison).effectiveSeverity = .FATAL := by
  cases valid : comparison.validReference <;>
    cases stream : comparison.output.referenceStreamId <;>
    simp [diffAgainstReference, matchedIntake, fatal, canDowngradeSeverity, valid, stream]

theorem non_content_rule_is_never_downgraded (comparison : ReferenceComparison)
    (other : canCompareContentRule comparison.output.ruleId = false) :
    diffAgainstReference comparison =
      { originalSeverity := comparison.output.severity
        effectiveSeverity := comparison.output.severity
        matchedIntakeReportId := none } := by
  cases valid : comparison.validReference <;>
    cases stream : comparison.output.referenceStreamId <;>
    simp [diffAgainstReference, matchedIntake, other, valid, stream]

theorem known_reference_covers_every_output_ms (comparison : ReferenceComparison)
    (id : String) (matched : matchedIntake comparison = some id) :
    ∃ reference stream, comparison.validReference = some reference ∧
      comparison.output.referenceStreamId = some stream ∧ reference.reportId = id ∧
      ∀ point, comparison.output.interval.containsMs point →
        ∃ finding ∈ reference.findings, matchingInput comparison.output stream finding = true ∧
          finding.interval.containsMs point := by
  cases valid : comparison.validReference with
  | none => simp [matchedIntake, valid] at matched
  | some reference =>
    cases streamId : comparison.output.referenceStreamId with
    | none => simp [matchedIntake, valid, streamId] at matched
    | some stream =>
      simp only [matchedIntake, valid, streamId, bind, Option.bind] at matched
      split at matched
      · rename_i covers
        have empty := (Bool.and_eq_true_iff.mp covers).2
        have covered := subtract_empty_iff_covered.mp (List.isEmpty_iff.mp empty)
        refine ⟨reference, stream, rfl, rfl, Option.some.inj matched, ?_⟩
        intro point inOutput
        obtain ⟨cut, fromCut, contains⟩ := covered point inOutput
        obtain ⟨finding, fromFinding, rfl⟩ := List.mem_map.mp fromCut
        exact ⟨finding, (List.mem_filter.mp fromFinding).1, (List.mem_filter.mp fromFinding).2, contains⟩
      · simp at matched

end bitovp.FileQc
