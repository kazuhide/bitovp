import Lean

namespace BitOVP.LiveDvrBudget

open Lean

/-- Integer window and cadence in the same units. Cadences are positive. -/
def segmentsForWindow (window cadence : Nat) : Nat :=
  if window = 0 then 0 else (window - 1) / cadence + 1

theorem windowCovered (window cadence : Nat) (positive : 0 < cadence) :
    window ≤ segmentsForWindow window cadence * cadence := by
  by_cases empty : window = 0
  · simp [empty]
  · have residue := Nat.mod_lt (window - 1) positive
    have division := Nat.mod_add_div' (window - 1) cadence
    simp [segmentsForWindow, empty, Nat.add_mul]
    omega

theorem previousCountIsShort (window cadence : Nat) (nonempty : 0 < window) :
    (segmentsForWindow window cadence - 1) * cadence < window := by
  have lower := Nat.div_mul_le_self (window - 1) cadence
  simpa [segmentsForWindow, Nat.ne_of_gt nonempty] using
    Nat.lt_of_le_of_lt lower (show window - 1 < window by omega)

/-- Each cadence belongs to one selected segment list for the full window. -/
def totalElements (window : Nat) (cadences : List Nat) : Nat :=
  (cadences.map (segmentsForWindow window)).sum

theorem totalWithMoreLists (window : Nat) (before added : List Nat) :
    totalElements window before ≤ totalElements window (before ++ added) := by
  simp [totalElements]

theorem orderDoesNotAffectTotal (window : Nat) {before after : List Nat}
    (reordered : before.Perm after) :
    totalElements window before = totalElements window after := by
  induction reordered with
  | nil => rfl
  | cons cadence _ equal =>
      simpa [totalElements] using congrArg (segmentsForWindow window cadence + ·) equal
  | swap a b rest =>
      simp [totalElements, Nat.add_assoc, Nat.add_comm, Nat.add_left_comm]
  | trans _ _ first second => exact first.trans second

inductive Level where
  | ok
  | warning
  | over
  deriving DecidableEq, ToJson

def classify (count : Nat) : Level :=
  if count > 54000 then .over else if count > 43200 then .warning else .ok

theorem overExactlyWhenAboveBudget (count : Nat) :
    classify count = .over ↔ 54000 < count := by
  by_cases over : 54000 < count <;> by_cases warning : 43200 < count <;>
    simp [classify, over, warning]

theorem warningExactlyBetweenBounds (count : Nat) :
    classify count = .warning ↔ 43200 < count ∧ count ≤ 54000 := by
  by_cases over : 54000 < count <;> by_cases warning : 43200 < count <;>
    simp [classify, over, warning, Nat.not_lt.mp]

theorem okExactlyAtOrBelowWarningBoundary (count : Nat) :
    classify count = .ok ↔ count ≤ 43200 := by
  by_cases over : 54000 < count <;> by_cases warning : 43200 < count <;>
    simp [classify, over, warning, Nat.not_lt.mp] <;> omega

structure Case where
  timeshiftMs : Nat
  segmentLengthsMs : List Nat
  perList : List Nat
  longestList : Nat
  total : Nat
  level : Level
  deriving ToJson

def makeCase (timeshiftMs : Nat) (segmentLengthsMs : List Nat) : Case :=
  let perList := segmentLengthsMs.map (segmentsForWindow timeshiftMs)
  { timeshiftMs, segmentLengthsMs, perList
    longestList := perList.foldl max 0
    total := totalElements timeshiftMs segmentLengthsMs
    level := classify (totalElements timeshiftMs segmentLengthsMs) }

def cases : List Case :=
  let authored := [
    makeCase 114000 [1140],
    -- 0.141 s cadence crosses 80% and 100% at exact decimal products.
    makeCase 6091199 [141],
    makeCase 6091200 [141],
    makeCase 6091201 [141],
    makeCase 7613999 [141],
    makeCase 7614000 [141],
    makeCase 7614001 [141],
    makeCase 10800000 [6000, 6000, 200],
    makeCase 10800000 [200, 6000, 6000],
    makeCase 10800000 [6000, 6000],
    makeCase 6804000 [141, 252],
    makeCase 6804000 [252, 141]
  ]
  let windowSizes := [0, 1, 999, 6000, 6100, 10000, 10799999, 10800000, 10800001, 27000000]
  let mixes := [[100], [141], [1000, 250], [1000, 1000], [6000, 1000, 200], [333, 999, 1500]]
  authored ++ windowSizes.flatMap (fun w => mixes.map (makeCase w))

end BitOVP.LiveDvrBudget

open Lean BitOVP.LiveDvrBudget in
def main : IO Unit := IO.println (toJson cases).compress
