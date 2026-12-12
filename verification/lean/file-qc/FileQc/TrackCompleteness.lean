import Lean

namespace bitovp.FileQc.TrackCompleteness

inductive TrackKind where
  | video
  | audio
  deriving DecidableEq

structure ScanEvidence where
  processSucceeded : Bool
  progressEnded : Bool
  decodeError : Bool
  unscopedError : Bool
  /-- Normalized diagnostics associated with their container stream indices. -/
  unverifiedPresentation : List Nat

/-- Evidence from one selected track. Measurements include window receipts when required. -/
structure TrackEvidence where
  stream : Nat
  kind : TrackKind
  decoderEofVerified : Bool
  measurementsVerified : Bool

def ScanEvidence.completedProcess (scan : ScanEvidence) : Bool :=
  scan.processSucceeded && scan.progressEnded && !scan.decodeError && !scan.unscopedError

def TrackEvidence.complete (track : TrackEvidence) (scan : ScanEvidence) : Bool :=
  decide (track.stream ∉ scan.unverifiedPresentation) &&
    track.decoderEofVerified && track.measurementsVerified

def scanComplete (scan : ScanEvidence) (selected : List TrackEvidence) : Bool :=
  scan.completedProcess && selected.all (·.complete scan)

def retainCompleteTrack (scan : ScanEvidence) (track : TrackEvidence) : Bool :=
  scan.completedProcess && track.complete scan

theorem unverified_presentation_denies_track (scan : ScanEvidence) (track : TrackEvidence)
    (affected : track.stream ∈ scan.unverifiedPresentation) :
    track.complete scan = false := by
  simp [TrackEvidence.complete, affected]

theorem unverified_selected_presentation_denies_scan (scan : ScanEvidence)
    (selected : List TrackEvidence) (track : TrackEvidence) (present : track ∈ selected)
    (affected : track.stream ∈ scan.unverifiedPresentation) :
    scanComplete scan selected = false := by
  apply Bool.eq_false_iff.mpr
  intro completed
  simp only [scanComplete, Bool.and_eq_true, List.all_eq_true] at completed
  have certified := completed.2 track present
  simp [unverified_presentation_denies_track scan track affected] at certified

theorem affected_track_evidence_is_withheld (scan : ScanEvidence) (track : TrackEvidence)
    (affected : track.stream ∈ scan.unverifiedPresentation) :
    retainCompleteTrack scan track = false := by
  simp [retainCompleteTrack, unverified_presentation_denies_track scan track affected]

theorem retention_requires_exact_scope_and_completion (scan : ScanEvidence)
    (track : TrackEvidence) :
    retainCompleteTrack scan track = true ↔
      scan.processSucceeded = true ∧ scan.progressEnded = true ∧
      scan.decodeError = false ∧ scan.unscopedError = false ∧
      track.stream ∉ scan.unverifiedPresentation ∧ track.decoderEofVerified = true ∧
      track.measurementsVerified = true := by
  simp [retainCompleteTrack, ScanEvidence.completedProcess, TrackEvidence.complete, and_assoc]

theorem incomplete_process_denies_track_retention (scan : ScanEvidence) (track : TrackEvidence)
    (incomplete : scan.completedProcess = false) :
    retainCompleteTrack scan track = false := by
  simp [retainCompleteTrack, incomplete]

theorem foreign_presentation_diagnostic_preserves_track (scan : ScanEvidence)
    (track : TrackEvidence) (other : Nat) (different : track.stream ≠ other) :
    retainCompleteTrack
      { scan with unverifiedPresentation := other :: scan.unverifiedPresentation } track =
    retainCompleteTrack scan track := by
  simp [retainCompleteTrack, ScanEvidence.completedProcess, TrackEvidence.complete, different]

theorem scoped_failure_preserves_independent_track (scan : ScanEvidence)
    (selected : List TrackEvidence) (affected independent : TrackEvidence)
    (present : affected ∈ selected) (different : independent.stream ≠ affected.stream)
    (retained : retainCompleteTrack scan independent = true) :
    let flagged := { scan with
      unverifiedPresentation := affected.stream :: scan.unverifiedPresentation }
    scanComplete flagged selected = false ∧ retainCompleteTrack flagged independent = true := by
  constructor
  · exact unverified_selected_presentation_denies_scan _ selected affected present (by simp)
  · exact (foreign_presentation_diagnostic_preserves_track scan independent _ different).trans retained

end bitovp.FileQc.TrackCompleteness
