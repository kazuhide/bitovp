import FileQc.VerdictAndGate

open Lean

namespace bitovp.FileQc

inductive StandardProfile where
  | STANDARD_FULL_GUARD | OUTPUT_FOCUSED | STRICT_DUAL_FULL | FULL_SIGNAL_REVIEW
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

inductive SignalScan where
  | STRUCTURE_ONLY | TARGETED | FULL
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

inductive LoudnessPolicy where
  | OFF | IF_AUDIO_CHANGED | REQUIRED
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

inductive PerceptualPolicy where
  | OFF | BY_POLICY | REQUIRED
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

structure StageChecks where
  dualStructuralProbe : Bool := true
  signalScan : SignalScan
  loudness : LoudnessPolicy
  perceptualQuality : PerceptualPolicy
  deliveryConstraints : Bool
  compareTimelineToIntake : Bool
  compareKnownIntakeFindings : Bool
  requirePrivateOutput : Bool
  publicationGate : Option GateMode
  deriving FromJson, ToJson

def profileChecks (profile : StandardProfile) (direction : Direction) : StageChecks :=
  match direction with
  | .INTAKE =>
    let fullScan := profile != .OUTPUT_FOCUSED
    { signalScan := if fullScan then .FULL else .STRUCTURE_ONLY
      loudness := if fullScan then .REQUIRED else .OFF
      perceptualQuality := .OFF
      deliveryConstraints := false
      compareTimelineToIntake := false
      compareKnownIntakeFindings := false
      requirePrivateOutput := false
      publicationGate := none }
  | .OUTPUT =>
    { signalScan := if profile = .STRICT_DUAL_FULL ∨ profile = .FULL_SIGNAL_REVIEW then .FULL else .TARGETED
      loudness := if profile == .STANDARD_FULL_GUARD then .IF_AUDIO_CHANGED else .REQUIRED
      perceptualQuality := if profile = .STANDARD_FULL_GUARD ∨ profile = .FULL_SIGNAL_REVIEW then .BY_POLICY else .REQUIRED
      deliveryConstraints := true
      compareTimelineToIntake := true
      compareKnownIntakeFindings := decide (profile = .STRICT_DUAL_FULL ∨ profile = .FULL_SIGNAL_REVIEW)
      requirePrivateOutput := true
      publicationGate := some .BLOCK_PUBLISH }

theorem standard_profiles_keep_output_checks (profile : StandardProfile) :
    let checks := profileChecks profile .OUTPUT
    checks.deliveryConstraints = true ∧ checks.compareTimelineToIntake = true ∧
      checks.requirePrivateOutput = true ∧ checks.publicationGate = some .BLOCK_PUBLISH :=
  ⟨rfl, rfl, rfl, rfl⟩

theorem reference_comparison_requires_full_signal_scan (profile : StandardProfile) (direction : Direction)
    (enabled : (profileChecks profile direction).compareKnownIntakeFindings = true) :
    (profile = .STRICT_DUAL_FULL ∨ profile = .FULL_SIGNAL_REVIEW) ∧ direction = .OUTPUT ∧ (profileChecks profile direction).signalScan = .FULL := by
  cases profile <;> cases direction <;> simp_all [profileChecks]

theorem full_review_requires_both_measures (direction : Direction) :
    (profileChecks .FULL_SIGNAL_REVIEW direction).signalScan = .FULL ∧
    (profileChecks .FULL_SIGNAL_REVIEW direction).loudness = .REQUIRED ∧
    (profileChecks .FULL_SIGNAL_REVIEW direction).compareKnownIntakeFindings = decide (direction = .OUTPUT) := by
  cases direction <;> decide

end bitovp.FileQc
