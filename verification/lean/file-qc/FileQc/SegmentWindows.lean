import Lean.Data.Json
open Lean
namespace bitovp.FileQc
structure SegmentWindow where
  expectedUs : Nat
  startUs : Nat
  durationUs : Nat
  available : Nat
  «from» : Nat
  «until» : Nat
  deriving FromJson, ToJson

def inspectWindow (s : SegmentWindow) : String :=
  if s.expectedUs ≠ s.startUs then "timeline"
  else if s.durationUs = 0 then "duration"
  else if s.available = 0 then "empty"
  else if s.from ≥ s.until ∨ s.until > s.available then "range"
  else "valid"

theorem valid_window_iff (s : SegmentWindow) :
    inspectWindow s = "valid" ↔ s.expectedUs = s.startUs ∧ s.durationUs > 0 ∧
      s.from < s.until ∧ s.until ≤ s.available := by
  unfold inspectWindow
  repeat first | split | omega | simp_all

theorem valid_windows_are_adjacent (a b : SegmentWindow)
    (prev : a.startUs + a.durationUs = b.expectedUs)
    (ha : inspectWindow a = "valid") (hb : inspectWindow b = "valid") :
    a.startUs < b.startUs ∧ a.startUs + a.durationUs = b.startUs := by
  rw [valid_window_iff] at ha hb
  omega
end bitovp.FileQc
