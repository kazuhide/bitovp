import Lean.Data.Json
open Lean
namespace bitovp.FileQc

/-- Half-open measured intervals in integer milliseconds. No tolerance or rounded overlap. -/
structure SceneWindow where
  aStart : Nat
  aEnd : Nat
  bStart : Nat
  bEnd : Nat
  deriving FromJson, ToJson

structure SceneOverlap where
  common : Nat
  onlyA : Nat
  onlyB : Nat
  deriving FromJson, ToJson

def SceneWindow.overlap (w : SceneWindow) : Option SceneOverlap :=
  if w.aStart < w.aEnd ∧ w.bStart < w.bEnd then
    let common := min w.aEnd w.bEnd - max w.aStart w.bStart
    some ⟨common, w.aEnd - w.aStart - common, w.bEnd - w.bStart - common⟩
  else none

/-- Coalescing a freeze (B) with black (A) cannot hide a protruding frame. -/
theorem no_uncovered_freeze_iff (w : SceneWindow) (out : SceneOverlap)
    (valid : w.overlap = some out) :
    out.onlyB = 0 ↔ w.aStart ≤ w.bStart ∧ w.bEnd ≤ w.aEnd := by
  unfold SceneWindow.overlap at valid
  split at valid
  · simp only [Option.some.injEq] at valid
    subst out
    simp
    omega
  · contradiction

theorem no_lost_milliseconds (w : SceneWindow) (out : SceneOverlap)
    (valid : w.overlap = some out) :
    out.onlyA + out.common = w.aEnd - w.aStart ∧
    out.onlyB + out.common = w.bEnd - w.bStart := by
  unfold SceneWindow.overlap at valid
  split at valid
  · simp only [Option.some.injEq] at valid
    subst out
    simp
    omega
  · contradiction
/-- Inputs are observations, never an assertion of artistic intent. -/
structure SceneDecision where
  eligible : Bool
  continuousPts : Bool
  interior : Bool
  fadeOut : Bool
  fadeIn : Bool
  audible : Bool
  soundFade : Bool
  silence : Bool
  boundedQuiet : Bool
  movingPicture : Bool
  durationMs : Nat
  deriving FromJson, ToJson

def SceneDecision.classify (d : SceneDecision) : Option String :=
  if !d.eligible || !d.continuousPts || d.durationMs < 1 || d.durationMs > 5000 then none
  else if d.silence then
    if !d.interior || !d.boundedQuiet || d.audible then none
    else if d.fadeOut && d.fadeIn then
      if d.soundFade then some "CINEMATIC_FADE" else some "FADE_SILENCE"
    else if d.movingPicture then some "PICTURE_SILENCE" else none
  else if d.soundFade && d.interior && d.fadeOut && d.fadeIn then some "CINEMATIC_FADE"
  else if d.soundFade && !d.interior && d.fadeIn && !d.fadeOut && d.durationMs ≤ 1000 then some "OPENING_FADE"
  else if !d.audible then none
  else if !d.interior then
    if d.durationMs ≤ 1000 ∧ (d.fadeIn || d.fadeOut) then some "EDGE_FADE" else none
  else if d.fadeOut && d.fadeIn then some "CINEMATIC_FADE" else some "SOUNDED_BLACK"

theorem info_iff_complete_fade (d : SceneDecision) :
    d.classify = some "CINEMATIC_FADE" ↔
    d.eligible ∧ d.continuousPts ∧ d.interior ∧ d.fadeIn ∧ d.fadeOut ∧
    ((d.silence ∧ d.boundedQuiet ∧ ¬d.audible ∧ d.soundFade) ∨
      (¬d.silence ∧ (d.audible ∨ d.soundFade))) ∧ d.durationMs ≥ 1 ∧ d.durationMs ≤ 5000 := by
  unfold SceneDecision.classify
  repeat' first | split | (simp_all; done) | grind

theorem opening_info_needs_two_rises (d : SceneDecision)
    (h : d.classify = some "OPENING_FADE") :
    d.eligible ∧ d.continuousPts ∧ ¬d.interior ∧ d.fadeIn ∧ d.soundFade ∧
      ¬d.silence ∧ d.durationMs ≥ 1 ∧ d.durationMs ≤ 1000 := by
  unfold SceneDecision.classify at h
  repeat' first | split at h | (simp_all; done) | grind

theorem unresolved_quiet_cannot_pass (d : SceneDecision)
    (quiet : d.silence = true) (unresolved : d.boundedQuiet = false) :
    d.classify = none := by
  simp [SceneDecision.classify, quiet, unresolved]
structure SceneTransfer where
  aligned : Bool
  overlap : Bool
  contained : Bool
  exact : Bool
  comparable : Bool
  approved : Bool
  matchingFade : Bool
  deriving FromJson, ToJson

def SceneTransfer.classify (e : SceneTransfer) : String :=
  if !e.aligned then "UNVERIFIED"
  else if !e.overlap then "NEW"
  else if !e.contained then "EXTENDED"
  else if !e.exact || !e.comparable then "UNVERIFIED"
  else if e.approved then "MATCHED"
  else if e.matchingFade then "CINEMATIC_MATCH" else "UNAPPROVED"

theorem transfer_iff_measured_and_confirmed (e : SceneTransfer) :
    e.classify = "MATCHED" ↔ e.aligned ∧ e.overlap ∧ e.contained ∧
      e.exact ∧ e.comparable ∧ e.approved := by
  unfold SceneTransfer.classify
  repeat' first | split | (simp_all; done) | grind

theorem independent_fade_is_distinct_from_consent (e : SceneTransfer) :
    e.classify = "CINEMATIC_MATCH" ↔ e.aligned ∧ e.overlap ∧ e.contained ∧
      e.exact ∧ e.comparable ∧ ¬e.approved ∧ e.matchingFade := by
  unfold SceneTransfer.classify
  repeat' first | split | (simp_all; done) | grind

/-- For finite, unclipped observations, each encoded level is rounded to
the nearest whole LU. The 128-unit offset cancels in the comparison. -/
theorem rounded_local_sound_bound (a b x y : Int)
    (left : 100 * x - 50 ≤ a ∧ a < 100 * x + 50)
    (right : 100 * y - 50 ≤ b ∧ b < 100 * y + 50)
    (matchLevels : -2 ≤ x - y ∧ x - y ≤ 2) :
    -300 < a - b ∧ a - b < 300 := by
  omega

end bitovp.FileQc
