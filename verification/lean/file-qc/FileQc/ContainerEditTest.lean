import FileQc.ContainerEdit

open bitovp.FileQc.ContainerEdit

private def aligned : Edit := ⟨0, 1520, 1000, 25⟩
private def fractional : Edit := ⟨0, 1495, 1000, 25⟩

-- The sample finishing exactly at the edit end is whole.
example : aligned.floorEnd = 38 ∧ aligned.ceilEnd = 38 ∧
    aligned.containsWholeSample 37 38 ∧ ¬ aligned.selectsStart 38 := by
  unfold aligned Edit.floorEnd Edit.ceilEnd Edit.containsWholeSample Edit.selectsStart Edit.endNumerator
  decide

-- One start would be lost at floor 37. Its sample crosses the true end at 37.375.
example : fractional.floorEnd = 37 ∧ fractional.ceilEnd = 38 ∧
    fractional.selectsStart 37 ∧ ¬ fractional.selectsStart 38 ∧
    fractional.containsWholeSample 36 37 ∧ ¬ fractional.containsWholeSample 37 38 := by
  unfold fractional Edit.floorEnd Edit.ceilEnd Edit.selectsStart Edit.containsWholeSample Edit.endNumerator
  decide

-- A movie-clock duration rounded from 37 complete 24 fps samples.
private def coversTail : Edit := ⟨0, 1542, 1000, 12288⟩

example : coversTail.floorEnd = 18948 ∧ coversTail.ceilEnd = 18949 ∧
    coversTail.containsWholeSample 18432 18944 := by
  unfold coversTail Edit.floorEnd Edit.ceilEnd Edit.containsWholeSample Edit.endNumerator
  decide

-- Reordered VFR fixture in scan.ffmpeg.test.ts. At PTS 360, the next PTS
-- is 400 but the sample table reports a 120 tick delta. An edit ending
-- at 410 distinguishes the two bounds even with identical clock scales.
private def reordered : Edit := ⟨0, 410, 1000, 1000⟩

example : reordered.containsWholeSample 360 400 ∧
    ¬ reordered.containsWholeSample 360 (360 + 120) := by
  unfold reordered Edit.containsWholeSample Edit.endNumerator
  decide

-- One hour plus one movie tick, with a nonzero media start and a 90 kHz track.
private def longClip : Edit := ⟨900000, 3603601, 1001, 90000⟩

example : longClip.floorEnd = 324900089 ∧ longClip.ceilEnd = 324900090 ∧
    longClip.containsWholeSample 324898200 324900000 := by
  unfold longClip Edit.floorEnd Edit.ceilEnd Edit.containsWholeSample Edit.endNumerator
  decide

-- Two seconds of leading empty edit shifts PTS by exactly 180,000 media ticks.
example : (324900000 + 180000 : Int) - (324898200 + 180000) = 1800 ∧
    ((longClip.mediaStart + 180000 ≤ 324898200 + 180000 ∧
      (324898200 : Int) + 180000 < 324900000 + 180000 ∧
      (324900000 + 180000) * longClip.movieScale ≤ longClip.endNumerator + 2002 * longClip.mediaScale) ↔
      longClip.containsWholeSample 324898200 324900000) := by
  exact exact_leading_empty_shift_preserves_interval longClip 2002 180000 324898200 324900000 (by decide)

-- SimpleBlock with one sample, DefaultDuration in ns and a 1 ms track clock.
-- A whole-tick QC threshold is reached exactly when the source reaches it.
private theorem defaultDurationThreshold (ns threshold : Int) :
    threshold ≤ ns / 1000000 ↔ threshold * 1000000 ≤ ns :=
  Int.le_ediv_iff_mul_le (by decide)

example : ¬ (500 : Int) ≤ 499600000 / 1000000 ∧
    (500 : Int) ≤ 500000000 / 1000000 := by
  rw [defaultDurationThreshold, defaultDurationThreshold]
  decide
