import Lean

namespace bitovp.FileQc.ContainerEdit

/-- A unit-rate edit with a start in media ticks and a length in movie ticks. -/
structure Edit where
  mediaStart : Int
  movieDuration : Int
  movieScale : Int
  mediaScale : Int

/-- The exact end in media ticks is this numerator divided by the positive movie scale. -/
def Edit.endNumerator (edit : Edit) : Int :=
  edit.mediaStart * edit.movieScale + edit.movieDuration * edit.mediaScale

def Edit.floorEnd (edit : Edit) : Int :=
  edit.endNumerator / edit.movieScale

def Edit.ceilEnd (edit : Edit) : Int :=
  (edit.endNumerator + edit.movieScale - 1) / edit.movieScale

def Edit.selectsStart (edit : Edit) (pts : Int) : Prop :=
  edit.mediaStart ≤ pts ∧ pts * edit.movieScale < edit.endNumerator

def Edit.containsWholeSample (edit : Edit) (start finish : Int) : Prop :=
  edit.mediaStart ≤ start ∧ start < finish ∧
    finish * edit.movieScale ≤ edit.endNumerator

/-- The integer media start can be added after rounding the duration upward. -/
theorem ceiling_end_from_relative_duration (edit : Edit) (positive : 0 < edit.movieScale) :
    edit.ceilEnd = edit.mediaStart +
      (edit.movieDuration * edit.mediaScale + edit.movieScale - 1) / edit.movieScale := by
  unfold Edit.ceilEnd Edit.endNumerator
  rw [show edit.mediaStart * edit.movieScale + edit.movieDuration * edit.mediaScale +
        edit.movieScale - 1 =
      edit.mediaStart * edit.movieScale +
        (edit.movieDuration * edit.mediaScale + edit.movieScale - 1) by omega]
  exact Int.mul_add_ediv_right _ _ (Int.ne_of_gt positive)

theorem integer_start_before_ceiling (edit : Edit) (positive : 0 < edit.movieScale)
    (pts : Int) :
    pts < edit.ceilEnd ↔ pts * edit.movieScale < edit.endNumerator := by
  have ceiling : edit.endNumerator ≤ pts * edit.movieScale ↔ edit.ceilEnd ≤ pts :=
    Int.le_mul_iff_le_left positive
  simpa only [Int.not_le] using not_congr ceiling.symm

theorem ceiling_selects_exact_sample_starts (edit : Edit) (positive : 0 < edit.movieScale)
    (pts : Int) :
    edit.mediaStart ≤ pts ∧ pts < edit.ceilEnd ↔ edit.selectsStart pts := by
  rw [integer_start_before_ceiling edit positive, Edit.selectsStart]

theorem end_ticks_of_fractional_boundary (edit : Edit) (positive : 0 < edit.movieScale)
    (r : Int) (lower : r * edit.movieScale < edit.endNumerator)
    (upper : edit.endNumerator < (r + 1) * edit.movieScale) :
    edit.floorEnd = r ∧ edit.ceilEnd = r + 1 := by
  have floorLower : r ≤ edit.floorEnd := Int.le_ediv_of_mul_le positive (Int.le_of_lt lower)
  have floorUpper : edit.floorEnd < r + 1 := Int.ediv_lt_of_lt_mul positive upper
  have ceilLower := (integer_start_before_ceiling edit positive r).mpr lower
  have ceilUpper : edit.ceilEnd ≤ r + 1 :=
    (Int.le_mul_iff_le_left positive).mp (Int.le_of_lt upper)
  omega

/-- The floor misses only a start at the last tick strictly inside a fractional edit. -/
theorem floor_omits_exactly_boundary_tick (edit : Edit) (positive : 0 < edit.movieScale)
    (r pts : Int) (lower : r * edit.movieScale < edit.endNumerator)
    (upper : edit.endNumerator < (r + 1) * edit.movieScale) :
    edit.selectsStart pts ∧ ¬ pts < edit.floorEnd ↔ edit.mediaStart ≤ pts ∧ pts = r := by
  have ends := end_ticks_of_fractional_boundary edit positive r lower upper
  rw [← ceiling_selects_exact_sample_starts edit positive, ends.1, ends.2]
  omega

/-- A proved full sample may end at or before the exact boundary with either clock. -/
theorem whole_sample_iff_finish_at_most_floor (edit : Edit) (positive : 0 < edit.movieScale)
    (start finish : Int) :
    edit.containsWholeSample start finish ↔
      edit.mediaStart ≤ start ∧ start < finish ∧ finish ≤ edit.floorEnd := by
  simp only [Edit.containsWholeSample, Edit.floorEnd, Int.le_ediv_iff_mul_le positive]

theorem crossing_sample_selected_but_not_whole (edit : Edit) (positive : 0 < edit.movieScale)
    (start finish : Int) (within : edit.mediaStart ≤ start)
    (begins : start * edit.movieScale < edit.endNumerator)
    (ends : edit.endNumerator < finish * edit.movieScale) :
    (edit.mediaStart ≤ start ∧ start < edit.ceilEnd) ∧ ¬ edit.containsWholeSample start finish :=
  ⟨(ceiling_selects_exact_sample_starts edit positive start).mpr ⟨within, begins⟩,
    fun whole => Int.not_le_of_gt ends whole.2.2⟩

theorem exact_leading_empty_shift_preserves_interval (edit : Edit)
    (leadingMovieTicks shift start finish : Int)
    (exactShift : shift * edit.movieScale = leadingMovieTicks * edit.mediaScale) :
    (finish + shift) - (start + shift) = finish - start ∧
    ((edit.mediaStart + shift ≤ start + shift ∧ start + shift < finish + shift ∧
      (finish + shift) * edit.movieScale ≤ edit.endNumerator + leadingMovieTicks * edit.mediaScale) ↔
      edit.containsWholeSample start finish) := by
  unfold Edit.containsWholeSample
  rw [Int.add_mul, ← exactShift]
  omega

end bitovp.FileQc.ContainerEdit
