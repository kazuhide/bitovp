import FileQc.AcquisitionPolicy

open Lean

namespace bitovp.FileQc

/-- These are decoder frame flags on an observed frame. -/
inductive SampledFieldOrder where
  | PROGRESSIVE | TFF | BFF
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

structure SampledTimeBase where
  num : Nat
  den : Nat
  deriving Repr, FromJson, ToJson

structure SampledFrame where
  pts : Option Nat
  interlaced : Option Bool
  topFieldFirst : Option Bool
  deriving Repr, FromJson, ToJson

structure SampledFieldOrderInput where
  window : Interval
  timeBase : SampledTimeBase
  frames : List SampledFrame
  deriving Repr, FromJson, ToJson

structure SampledFrameObservation where
  pts : Nat
  fieldOrder : Option SampledFieldOrder
  deriving Repr, FromJson, ToJson

structure SampledFieldReport where
  scope : AcquisitionScope
  window : Interval
  timeBase : SampledTimeBase
  observations : List SampledFrameObservation
  deriving Repr, FromJson, ToJson

/-- PTS membership on the zero-origin presentation timeline, without rounding. -/
def sampledPointInWindow (window : Interval) (timeBase : SampledTimeBase) (pts : Nat) : Bool :=
  let scaledPts := pts * timeBase.num * 1000
  decide (window.startMs * timeBase.den ≤ scaledPts ∧ scaledPts < window.endMs * timeBase.den)

def classifySampledFieldOrder : Option Bool → Option Bool → Option SampledFieldOrder
  | some false, _ => some .PROGRESSIVE
  | some true, some true => some .TFF
  | some true, some false => some .BFF
  | _, _ => none

private def observeFrame (input : SampledFieldOrderInput) (frame : SampledFrame) :
    Option SampledFrameObservation := do
  let pts ← frame.pts
  if sampledPointInWindow input.window input.timeBase pts then
    some { pts, fieldOrder := classifySampledFieldOrder frame.interlaced frame.topFieldFirst }
  else none

def SampledFieldOrderInput.evaluate (input : SampledFieldOrderInput) : Option SampledFieldReport :=
  if input.window.startMs < input.window.endMs ∧
      input.window.endMs - input.window.startMs ≤ 2000 ∧
      0 < input.timeBase.num ∧ 0 < input.timeBase.den ∧ input.frames.length ≤ 64 then
    some { scope := .SAMPLED
           window := input.window
           timeBase := input.timeBase
           observations := input.frames.filterMap (observeFrame input) }
  else none

private theorem observation_in_window (input : SampledFieldOrderInput) (frame : SampledFrame)
    (observation : SampledFrameObservation) (measured : observeFrame input frame = some observation) :
    sampledPointInWindow input.window input.timeBase observation.pts = true := by
  cases hpts : frame.pts with
  | none => simp [observeFrame, hpts] at measured
  | some pts =>
    by_cases h : sampledPointInWindow input.window input.timeBase pts = true
    · simp [observeFrame, hpts, h] at measured
      cases measured
      exact h
    · simp [observeFrame, hpts, h] at measured

theorem sampled_report_only_contains_requested_points (input : SampledFieldOrderInput)
    (report : SampledFieldReport) (measured : input.evaluate = some report)
    (observation : SampledFrameObservation) (included : observation ∈ report.observations) :
    sampledPointInWindow input.window input.timeBase observation.pts = true := by
  unfold SampledFieldOrderInput.evaluate at measured
  split at measured
  · cases measured
    obtain ⟨frame, _, evidence⟩ := List.mem_filterMap.mp included
    exact observation_in_window input frame observation evidence
  · contradiction

theorem absent_sampled_field_order_stays_unknown (topFieldFirst : Option Bool) :
    classifySampledFieldOrder none topFieldFirst = none ∧
    classifySampledFieldOrder (some true) none = none := by
  simp [classifySampledFieldOrder]

theorem too_many_sampled_frames_are_unmeasured (input : SampledFieldOrderInput)
    (tooMany : 64 < input.frames.length) : input.evaluate = none := by
  simp [SampledFieldOrderInput.evaluate, Nat.not_le.mpr tooMany]

theorem sampled_field_report_cannot_authorize_full (input : SampledFieldOrderInput)
    (report : SampledFieldReport) (measured : input.evaluate = some report)
    (completed matchesSource mandatoryFactsMeasured : Bool) :
    mayAcceptAcquisitionEvidence {
      required := .FULL
      receipt := { scope := some report.scope, completed, matchesSource, mandatoryFactsMeasured }
    } = false := by
  apply partial_scan_never_passes_full_rule
  unfold SampledFieldOrderInput.evaluate at measured
  split at measured
  · cases measured
    simp
  · contradiction

end bitovp.FileQc
