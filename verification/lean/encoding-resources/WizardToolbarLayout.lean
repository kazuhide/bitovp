import Lean

/-!
The toolbar places an entire action line beside its heading or below it.
Within that line, the groups stay beside each other when they fit. Preferred
widths are measured in discrete units. Playwright supplies the actual DOM
geometry, including shrinking and containment when an isolated group is wide.
-/

namespace BitOVP.WizardToolbarLayout

open Lean

set_option autoImplicit false
set_option warningAsError true

structure Widths where
  form : Nat
  heading : Nat
  primary : Nat
  secondary : Option Nat
  ticksPerPixel : Nat
  deriving FromJson

structure Rows where
  headingInline : Bool
  actionsInline : Bool
  deriving ToJson

private def headingGap (w : Widths) : Nat := 12 * w.ticksPerPixel
private def actionGap (w : Widths) : Nat := 8 * w.ticksPerPixel

private def actionWidth (w : Widths) : Nat :=
  w.primary + match w.secondary with
  | none => 0
  | some secondary => secondary + actionGap w

/-- Check the rightmost possible start of the trailing group. -/
private def beside (width leading gap trailing : Nat) : Bool :=
  decide (trailing ≤ width ∧ leading + gap ≤ width - trailing)

/-- Right-aligning works exactly when *some* start coordinate respects both
    the gap after the leading group and containment within the form. -/
private theorem beside_hasPlacement (width leading gap trailing : Nat) :
    beside width leading gap trailing = true ↔
      ∃ x : Nat, leading + gap ≤ x ∧ x + trailing ≤ width := by
  simp only [beside, decide_eq_true_eq]
  constructor
  · rintro ⟨trailingFits, enoughSpace⟩
    exact ⟨width - trailing, enoughSpace, by omega⟩
  · rintro ⟨x, enoughSpace, contained⟩
    omega

def predict (w : Widths) : Rows :=
  { headingInline := beside w.form w.heading (headingGap w) (actionWidth w)
    actionsInline := match w.secondary with
      | none => true
      | some secondary => beside w.form secondary (actionGap w) w.primary }

theorem headingJoinsExactlyWhenActionLineFits (w : Widths) :
    (predict w).headingInline = true ↔
      ∃ actionStart : Nat,
        w.heading + headingGap w ≤ actionStart ∧ actionStart + actionWidth w ≤ w.form :=
  beside_hasPlacement _ _ _ _

theorem actionsJoinExactlyWhenBothGroupsFit (w : Widths) (secondary : Nat)
    (present : w.secondary = some secondary) :
    (predict w).actionsInline = true ↔
      ∃ primaryStart : Nat,
        secondary + actionGap w ≤ primaryStart ∧ primaryStart + w.primary ≤ w.form := by
  simpa only [predict, present] using beside_hasPlacement w.form secondary (actionGap w) w.primary

theorem primaryUsesOneActionLine (w : Widths) (single : w.secondary = none) :
    (predict w).actionsInline = true := by
  simp [predict, single]

theorem headingJoinsOnlyAnUnbrokenActionLine (w : Widths)
    (inline : (predict w).headingInline = true) : (predict w).actionsInline = true := by
  cases present : w.secondary with
  | none => exact primaryUsesOneActionLine w present
  | some secondary =>
    rcases (headingJoinsExactlyWhenActionLineFits w).mp inline with ⟨start, _, contained⟩
    apply (actionsJoinExactlyWhenBothGroupsFit w secondary present).mpr
    refine ⟨secondary + actionGap w, Nat.le_refl _, ?_⟩
    simp [actionWidth, present] at contained
    omega

end BitOVP.WizardToolbarLayout

open Lean BitOVP.WizardToolbarLayout in
def main : IO Unit := do
  let stdin ← IO.getStdin
  let input ← stdin.getLine
  let .ok (widths : List Widths) := Json.parse input >>= fromJson?
    | throw (IO.userError "Invalid wizard toolbar measurements")
  IO.println (toJson (widths.map predict)).compress
