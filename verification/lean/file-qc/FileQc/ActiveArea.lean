import Lean

namespace bitovp.FileQc.ActiveArea

/-- Integer ceiling used by the native tap for both temporal and spatial support. -/
def support (total scale : Nat) : Nat :=
  1 + (total - 1) / scale

theorem support_iff (total scale count : Nat) (ht : 0 < total) (hs : 0 < scale) :
    support total scale ≤ count ↔ total ≤ count * scale := by
  have threshold := Nat.div_lt_iff_lt_mul (x := total - 1) (y := count) hs
  unfold support
  omega

/-- For positive time bases, the integer PTS gap is exactly the one-second test.
    Only forward gaps enter this check, after the first observation. -/
theorem sample_interval (num den gap : Nat) (hn : 0 < num) (hd : 0 < den) :
    support den num ≤ gap ↔ den ≤ gap * num :=
  support_iff den num gap hd hn

theorem scan_line_support (across hits : Nat) (h : 0 < across) :
    support across 8 ≤ hits ↔ across ≤ hits * 8 :=
  support_iff across 8 hits h (by decide)

/-- Scalar code-space test, independent of endianness and storage depth. -/
theorem above_cutoff (maximum level : Nat) :
    24 * maximum / 255 < level ↔ 24 * maximum < level * 255 :=
  Nat.div_lt_iff_lt_mul (by decide)

/-- Span between the first and last supported scan lines, rounded inward. -/
def extent (first last : Nat) : Nat :=
  ((last - first + 1) / 2) * 2

theorem extent_within_raster (first last length : Nat)
    (pair : first < last) (inside : last < length) :
    2 ≤ extent first last ∧ extent first last % 2 = 0 ∧
    first + extent first last ≤ length ∧
    last ≤ first + extent first last := by
  unfold extent
  omega

/-- Compare presentation times before rounding either side to milliseconds. -/
def beforeEnd (num den endNum endDen : Nat) : Bool :=
  decide (num * endDen < endNum * den)

theorem end_excluded (num den endNum endDen : Nat)
    (atOrAfter : endNum * den ≤ num * endDen) :
    beforeEnd num den endNum endDen = false := by
  simp [beforeEnd, Nat.not_lt.mpr atOrAfter]

-- Same native and parser boundary fixtures as the worker tests.
example : support 1001 1 > 1000 ∧ support 1001 1 ≤ 1500 := by decide
example : extent 6 25 = 20 ∧ extent 4 17 = 14 := by decide
example : beforeEnd 10006 10000 10009 10000 = true := by decide
example : beforeEnd 90090 90000 1001 1000 = false := by decide

end bitovp.FileQc.ActiveArea
