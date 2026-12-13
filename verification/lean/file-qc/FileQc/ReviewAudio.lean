import Lean

open Lean

namespace bitovp.FileQc

/-- One observation in the selected metric's integer scale on the report clock. -/
structure ReviewReading where
  atMs : Int
  value : Option Int
  deriving FromJson, ToJson

structure ReviewDeltaInput where
  input : Option ReviewReading
  output : Option ReviewReading
  deriving FromJson, ToJson

/-- The CLI bounds individual integers. Their difference can still exceed that bound. -/
def ReviewDeltaInput.evaluate (pair : ReviewDeltaInput) : Option Int :=
  match pair.input, pair.output with
  | some ⟨a, some x⟩, some ⟨b, some y⟩ =>
    if 0 ≤ a ∧ a = b ∧ (y - x).natAbs ≤ 9007199254740991 then some (y - x)
    else none
  | _, _ => none

theorem review_delta_missing (i o : Option ReviewReading)
    (gap : (i.bind ReviewReading.value) = none ∨ (o.bind ReviewReading.value) = none) :
    ReviewDeltaInput.evaluate ⟨i, o⟩ = none := by
  unfold ReviewDeltaInput.evaluate
  split
  · simp_all
  · rfl

theorem review_delta_unsynchronized (a b : Int) (x y : Option Int) (mismatch : a ≠ b) :
    ReviewDeltaInput.evaluate ⟨some ⟨a, x⟩, some ⟨b, y⟩⟩ = none := by
  cases x <;> cases y <;> simp [ReviewDeltaInput.evaluate, mismatch]

theorem review_delta_exact (a b x y d : Int) :
    ReviewDeltaInput.evaluate ⟨some ⟨a, some x⟩, some ⟨b, some y⟩⟩ = some d ↔
    0 ≤ a ∧ a = b ∧ (y - x).natAbs ≤ 9007199254740991 ∧ d = y - x := by
  simp [ReviewDeltaInput.evaluate, and_assoc, eq_comm]

theorem review_delta_sign (a b x y d : Int)
    (observed : ReviewDeltaInput.evaluate ⟨some ⟨a, some x⟩, some ⟨b, some y⟩⟩ = some d) :
    (0 < d ↔ x < y) ∧ (d = 0 ↔ x = y) ∧ (d < 0 ↔ y < x) := by
  have exactValue := ((review_delta_exact a b x y d).mp observed).2.2.2
  omega

/-- Both endpoints of a display column are real signed samples. -/
structure PcmExtrema where
  min : Int
  max : Int
  deriving ToJson

def pcmExtrema (samples : List Int) : Option PcmExtrema :=
  samples.foldr (fun x previous => some (match previous with
    | none => ⟨x, x⟩
    | some b => ⟨min x b.min, max x b.max⟩)) none

/-- Every sample is inside the interval. Each endpoint occurs in the source,
so even a column of entirely positive or entirely negative values gets no zero padding. -/
theorem pcm_extrema_exact (samples : List Int) :
    match pcmExtrema samples with
    | none => samples = []
    | some b => b.min ∈ samples ∧ b.max ∈ samples ∧
      ∀ x ∈ samples, b.min ≤ x ∧ x ≤ b.max := by
  induction samples with
  | nil => rfl
  | cons x xs ih =>
    unfold pcmExtrema at *
    rw [List.foldr_cons]
    cases previous : List.foldr _ _ xs <;> rw [previous] at ih
    · change xs = [] at ih
      subst xs
      simp
    · rename_i b
      obtain ⟨lo, hi, bounded⟩ := ih
      refine ⟨?_, ?_, ?_⟩
      · simp only [Int.min_def, List.mem_cons]
        split <;> simp [lo]
      · simp only [Int.max_def, List.mem_cons]
        split <;> simp [hi]
      · intro y present
        rcases List.mem_cons.mp present with rfl | mem
        · exact ⟨Int.min_le_left _ _, Int.le_max_left _ _⟩
        · obtain ⟨lower, upper⟩ := bounded y mem
          exact ⟨Int.le_trans (Int.min_le_right _ _) lower,
            Int.le_trans upper (Int.le_max_right _ _)⟩

end bitovp.FileQc
