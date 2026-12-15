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
end bitovp.FileQc
