import FileQc.ShadowRegression

open Lean
namespace bitovp.FileQc.Shadow

inductive Detector where
  | NOT_APPLICABLE_OR_UNSUPPORTED | INVALID_OR_INCOMPLETE | TRUNCATED_AT_CAP | COMPLETE
  deriving ToJson, DecidableEq

def detector (eligible invalid : Bool) (dropped : Nat) : Detector :=
  if !eligible then .NOT_APPLICABLE_OR_UNSUPPORTED
  else if invalid then .INVALID_OR_INCOMPLETE
  else if dropped > 0 then .TRUNCATED_AT_CAP
  else .COMPLETE

theorem detector_partition (eligible invalid : Bool) (dropped : Nat) :
    let result := detector eligible invalid dropped
    (result = .NOT_APPLICABLE_OR_UNSUPPORTED ↔ ¬eligible) ∧
    (result = .INVALID_OR_INCOMPLETE ↔ eligible ∧ invalid) ∧
    (result = .TRUNCATED_AT_CAP ↔ eligible ∧ ¬invalid ∧ dropped > 0) ∧
    (result = .COMPLETE ↔ eligible ∧ ¬invalid ∧ dropped = 0) := by
  cases eligible <;> cases invalid <;> cases dropped <;> simp [detector]

theorem invalid_before_cap (dropped : Nat) :
    detector true true dropped = .INVALID_OR_INCOMPLETE := rfl

inductive ShortTerm where
  | LOG_INCOMPLETE | INSUFFICIENT_DURATION | NO_FULL_WINDOW | MEASURED
  deriving ToJson, DecidableEq

structure WindowLog where
  sr : Nat
  samples : Option Nat
  rows : Nat
  receipt : Option Nat
  invalid : Bool
  deriving FromJson, ToJson

abbrev WindowLog.complete (w : WindowLog) :=
  w.invalid = false ∧ 0 < w.sr / 10 ∧ w.samples.isSome = true ∧
  w.receipt = some w.rows ∧ w.rows = w.samples.getD 0 / (w.sr / 10)

abbrev WindowLog.longEnough (w : WindowLog) := 3 * w.sr ≤ w.samples.getD 0
abbrev WindowLog.full (w : WindowLog) := 3 * w.sr ≤ w.rows * (w.sr / 10)

def WindowLog.classify (w : WindowLog) : ShortTerm :=
  if ¬w.complete then .LOG_INCOMPLETE
  else if ¬w.longEnough then .INSUFFICIENT_DURATION
  else if ¬w.full then .NO_FULL_WINDOW
  else .MEASURED

theorem window_partition (w : WindowLog) :
    (w.classify = .LOG_INCOMPLETE ↔ ¬w.complete) ∧
    (w.classify = .INSUFFICIENT_DURATION ↔ w.complete ∧ ¬w.longEnough) ∧
    (w.classify = .NO_FULL_WINDOW ↔ w.complete ∧ w.longEnough ∧ ¬w.full) ∧
    (w.classify = .MEASURED ↔ w.complete ∧ w.longEnough ∧ w.full) := by
  unfold WindowLog.classify
  grind only

/-- Checking the last observed row is equivalent to the existence of a
complete three-second row. A finite loudness value alone is insufficient. -/
theorem full_iff_row (w : WindowLog) (h : w.complete) :
    w.full ↔ ∃ i : Nat, 0 < i ∧ i ≤ w.rows ∧ 3 * w.sr ≤ i * (w.sr / 10) ∧
      i * (w.sr / 10) ≤ w.samples.getD 0 := by
  obtain ⟨_, positive, _, _, rows⟩ := h
  constructor
  · intro full
    refine ⟨w.rows, ?_, Nat.le_refl _, full, ?_⟩
    · by_cases z : w.rows = 0
      · unfold WindowLog.full at full
        rw [z, Nat.zero_mul] at full
        omega
      · omega
    · rw [rows, Nat.mul_comm]
      exact Nat.mul_div_le ..
  · rintro ⟨i, _, hle, hlo, _⟩
    exact Nat.le_trans hlo (Nat.mul_le_mul_right _ hle)

inductive Edge where
  | INSUFFICIENT_OBSERVATION | INSUFFICIENT_VARIATION | FADE | STEP | AMBIGUOUS
  deriving ToJson, DecidableEq

structure EdgeInput where
  stats : Sums
  outer : Option Int
  near : Option Int
  anchor : Int
  pre : Bool
  adjacent : Bool
  mono : Nat
  durationNum : Nat
  durationDen : Nat
  deriving FromJson, ToJson

abbrev EdgeInput.observed (e : EdgeInput) :=
  4 ≤ e.stats.n ∧ 0 < e.stats.vx ∧ e.outer.isSome = true ∧ e.near.isSome = true

def EdgeInput.total (e : EdgeInput) := e.outer.getD 0 - e.anchor
def EdgeInput.jump (e : EdgeInput) : Int := (e.near.getD 0 - e.anchor).natAbs

abbrev EdgeInput.ramp (e : EdgeInput) :=
  e.adjacent = true ∧ 0 < e.durationDen ∧ 120 * e.durationDen ≤ 1000 * e.durationNum ∧
  e.anchor ≤ e.near.getD 0 ∧ 0 < e.stats.vy ∧
  (if e.pre then e.stats.cov < 0 else e.stats.cov > 0) ∧
  0 ≤ e.stats.margin ∧ 800 ≤ e.mono ∧ 100 * e.jump ≤ 25 * e.total

def EdgeInput.classify (e : EdgeInput) : Edge :=
  if ¬e.observed then .INSUFFICIENT_OBSERVATION
  else if e.total < 120 then .INSUFFICIENT_VARIATION
  else if e.ramp then .FADE
  else if 70 * e.total ≤ 100 * e.jump then .STEP
  else .AMBIGUOUS

theorem edge_partition (e : EdgeInput) :
    (e.classify = .INSUFFICIENT_OBSERVATION ↔ ¬e.observed) ∧
    (e.classify = .INSUFFICIENT_VARIATION ↔ e.observed ∧ e.total < 120) ∧
    (e.classify = .FADE ↔ e.observed ∧ ¬e.total < 120 ∧ e.ramp) ∧
    (e.classify = .STEP ↔ e.observed ∧ ¬e.total < 120 ∧ ¬e.ramp ∧ 70 * e.total ≤ 100 * e.jump) ∧
    (e.classify = .AMBIGUOUS ↔
      e.observed ∧ ¬e.total < 120 ∧ ¬e.ramp ∧ ¬70 * e.total ≤ 100 * e.jump) := by
  unfold EdgeInput.classify
  grind only

theorem degenerate_never_fades (e : EdgeInput)
    (bad : e.stats.n < 4 ∨ e.stats.vx ≤ 0 ∨ e.stats.vy ≤ 0 ∨ e.total < 120 ∨
      e.near.getD 0 < e.anchor) : e.classify ≠ .FADE := by
  intro fade
  obtain ⟨⟨n, vx, _⟩, total, _, _, _, near, vy, _⟩ :=
    (edge_partition e).2.2.1.mp fade
  omega

structure DetectorInput where
  eligible : Bool
  invalid : Bool
  dropped : Nat
  deriving FromJson, ToJson

def DetectorInput.classify (i : DetectorInput) := detector i.eligible i.invalid i.dropped

end bitovp.FileQc.Shadow
