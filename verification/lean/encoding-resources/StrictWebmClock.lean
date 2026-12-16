import Lean.Data.Json

/-!
One unlaced WebM video frame per block. Times are nonnegative ticks relative
to the first PTS. The track supplies a trusted DefaultDuration in ns and
each tick is a positive integer number of ns. A positive BlockDuration is
already in ticks. This models the integer clock only. The native test covers
demuxer selection and propagation to decoded frames.
-/
namespace bitovp.StrictWebmClock

set_option autoImplicit false

def duration (strict : Bool) (defaultNs tickNs : Nat) (block : Option Nat) : Nat :=
  match block with
  | some ticks => ticks
  | none => if strict then defaultNs / tickNs else (defaultNs + tickNs / 2) / tickNs

abbrev accepts (p q ticks : Nat) : Prop :=
  0 < ticks ∧ p < q ∧ p + ticks ≤ q

/-- Strict demuxing cannot shorten an authored interval to fit the next PTS. -/
theorem explicit_overlap (p q ticks ns tick : Nat) (strict : Bool) (overlap : q < p + ticks) :
    ¬ accepts p q (duration strict ns tick (some ticks)) := by
  simp only [duration, accepts]
  omega

/-- A strict fallback must contain a complete tick and fit the observed step.
    The upper bound is open: an overlap of even one whole tick still fails. -/
theorem strict_iff (p q ns tick : Nat) (ht : 0 < tick) :
    accepts p q (duration true ns tick none) ↔
      p < q ∧ tick ≤ ns ∧ ns < (q - p + 1) * tick := by
  have upper := Nat.div_lt_iff_lt_mul (x := ns) (y := q - p + 1) ht
  have lower := Nat.div_lt_iff_lt_mul (x := ns) (y := 1) ht
  rw [Nat.one_mul] at lower
  change 0 < ns / tick ∧ p < q ∧ p + ns / tick ≤ q ↔ _
  omega

/-- On a rational PTS grid, any constant rounding phase works if the
    fallback's whole ticks fit a grid period. No grid is assumed for VFR. -/
theorem phase_grid (base period scale ns tick : Nat) (hs : 0 < scale)
    (ht : 0 < tick) (one : tick ≤ ns) (fits : ns / tick ≤ period / scale) :
    accepts (base / scale) ((base + period) / scale) (duration true ns tick none) := by
  have bound : base / scale + period / scale ≤ (base + period) / scale := by
    apply (Nat.le_div_iff_mul_le hs).mpr
    rw [Nat.add_mul]
    exact Nat.add_le_add (Nat.div_mul_le_self base scale) (Nat.div_mul_le_self period scale)
  have positive := (Nat.le_div_iff_mul_le (x := 1) ht).mpr (by simpa using one)
  change 0 < ns / tick ∧ _ ∧ base / scale + ns / tick ≤ _
  omega

-- At 24 fps, the first PTS are 0, 42, 83 ms. Only the fallback may be floored.
example : accepts 42 83 (duration true 41666666 1000000 none) ∧
    ¬ accepts 42 83 (duration false 41666666 1000000 none) ∧
    ¬ accepts 42 83 (duration true 41666666 1000000 (some 42)) := by decide

/-- A VP9 repeat carries current packet timing even if the codec returns
    timing copied from its reference. A frame-rate hint is never evidence. -/
def attested (inferred : Bool) (p q packetPts packetTicks frameTicks : Nat) : Prop :=
  inferred = false ∧ packetPts = p ∧ packetTicks = frameTicks ∧ accepts p q frameTicks

theorem no_inferred (p q pt d f : Nat) : ¬ attested true p q pt d f := by
  simp [attested]

theorem no_hidden_overlap (i : Bool) (p q pt d f : Nat) (overlap : q < pt + d) :
    ¬ attested i p q pt d f := by
  simp only [attested, accepts]
  omega

structure Sample where
  p : Nat
  q : Nat
  defaultNs : Nat
  tickNs : Nat
  block : Option Nat
  deriving Lean.FromJson

def check (s : Sample) (strict : Bool) : Nat × Bool :=
  let ticks := duration strict s.defaultNs s.tickNs s.block
  (ticks, decide (accepts s.p s.q ticks))

end bitovp.StrictWebmClock

open bitovp.StrictWebmClock in
def main : IO Unit := do
  let line ← (← IO.getStdin).getLine
  let samples ← IO.ofExcept ((Lean.Json.parse line).bind (Lean.fromJson? (α := Array Sample)))
  IO.println (Lean.toJson (samples.map fun s => (check s true, check s false))).compress
