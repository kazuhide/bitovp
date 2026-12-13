import Lean

open Lean

namespace bitovp.FileQc

/-- The measured period is num / den seconds per frame on a zero-origin CFR clock. -/
structure ReviewFrameGrid where
  num : Nat
  den : Nat
  count : Nat
  deriving FromJson, ToJson

structure ReviewFrameInput where
  grid : ReviewFrameGrid
  startUs : Nat
  endUs : Nat
  currentUs : Nat
  direction : Int
  deriving FromJson, ToJson

structure ReviewFrameTarget where
  index : Nat
  timeUs : Nat
  deriving ToJson

def ReviewFrameGrid.indexAt (g : ReviewFrameGrid) (us : Nat) : Nat :=
  us * g.den / (g.num * 1000000)

/-- Round each absolute frame edge up once. Repeatedly adding a rounded period drifts. -/
def ReviewFrameGrid.firstUs (g : ReviewFrameGrid) (index : Nat) : Nat :=
  (index * (g.num * 1000000) + g.den - 1) / g.den

def ReviewFrameInput.evaluate (i : ReviewFrameInput) : Option ReviewFrameTarget :=
  let current := i.grid.indexAt i.currentUs
  let target := (current : Int) + i.direction
  let lo := max i.startUs (i.grid.firstUs target.toNat)
  let hi := min i.endUs (i.grid.firstUs (target.toNat + 1))
  if 0 < i.grid.num ∧ i.grid.num ≤ i.grid.den ∧ i.grid.den ≤ 240 * i.grid.num ∧
      i.startUs ≤ i.currentUs ∧ i.currentUs < i.endUs ∧ current < i.grid.count ∧
      (i.direction = -1 ∨ i.direction = 1) ∧ 0 ≤ target ∧ target.toNat < i.grid.count ∧ lo < hi then
    some ⟨target.toNat, (lo + hi) / 2⟩
  else none

theorem review_frame_contains (grid : ReviewFrameGrid) (positive : 0 < grid.den)
    (index us : Nat) (lower : grid.firstUs index ≤ us) (upper : us < grid.firstUs (index + 1)) :
    grid.indexAt us = index := by
  apply Nat.div_eq_of_lt_le
  · exact (Nat.le_mul_iff_le_left positive).mpr lower
  · exact Nat.lt_of_not_le fun h => (Nat.not_le.mpr upper) ((Nat.le_mul_iff_le_left positive).mp h)

/-- A successful seek lands on exactly one adjacent observed frame. Both the old and
new timestamps are inside the half-open preview, including partially visible frames. -/
theorem review_frame_step (i : ReviewFrameInput) (t : ReviewFrameTarget)
    (stepped : i.evaluate = some t) :
    i.startUs ≤ i.currentUs ∧ i.currentUs < i.endUs ∧ i.grid.indexAt i.currentUs < i.grid.count ∧
    i.startUs ≤ t.timeUs ∧ t.timeUs < i.endUs ∧ t.index < i.grid.count ∧
    (i.direction = -1 ∨ i.direction = 1) ∧
    (t.index : Int) = i.grid.indexAt i.currentUs + i.direction ∧
    i.grid.indexAt t.timeUs = t.index := by
  simp only [ReviewFrameInput.evaluate] at stepped
  split at stepped
  · rename_i valid
    cases stepped
    dsimp only
    obtain ⟨num, rate, _, started, beforeEnd, current, direction, nonnegative, count, overlap⟩ := valid
    refine ⟨started, beforeEnd, current, ?_, ?_, count, direction, Int.toNat_of_nonneg nonnegative, ?_⟩
    · omega
    · omega
    · apply review_frame_contains i.grid (Nat.lt_of_lt_of_le num rate) <;> omega
  · contradiction

end bitovp.FileQc
