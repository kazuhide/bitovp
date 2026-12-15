import Lean

/- Model of the display dimensions of an editing copy, given integer coded sizes
   and a reduced sample aspect ratio. Decoding and metadata parsing are separate. -/
namespace bitovp.EditingAspect

/-- The integer part decides which side of the odd midpoint contains n / d. -/
def nearestEven (n d : Nat) : Nat :=
  let q := n / d
  if q % 2 = 0 then q else q + 1

/-- The half-open interval includes its lower midpoint and excludes its upper one.
    In particular a tie always chooses the larger even size. -/
theorem nearest_iff (n d r : Nat) (hd : 0 < d) :
    nearestEven n d = r ↔ r % 2 = 0 ∧ r * d ≤ n + d ∧ n < r * d + d := by
  have remainder := Nat.mod_lt n hd
  have division := Nat.mod_add_div' n d
  have bounds : nearestEven n d % 2 = 0 ∧ nearestEven n d * d ≤ n + d ∧
      n < nearestEven n d * d + d := by
    unfold nearestEven
    dsimp only
    split
    · omega
    · rw [Nat.add_mul, Nat.one_mul]
      omega
  constructor
  · rintro rfl
    exact bounds
  · intro candidate
    by_cases h : nearestEven n d = r
    · exact h
    have separated : r + 2 ≤ nearestEven n d ∨ nearestEven n d + 2 ≤ r := by omega
    rcases separated with left | right
    · have := Nat.mul_le_mul_right d left
      rw [Nat.add_mul, Nat.two_mul] at this
      omega
    · have := Nat.mul_le_mul_right d right
      rw [Nat.add_mul, Nat.two_mul] at this
      omega

/-- Limit the change in the scaled dimension to one part in 400 of its ideal size. -/
def fit (size mul div : Nat) : Option Nat :=
  let n := size * mul
  let r := nearestEven n div
  if 2 ≤ r ∧ r ≤ size ∧ 399 * n ≤ 400 * (r * div) ∧ 400 * (r * div) ≤ 401 * n
  then some r else none

/-- Admission is equivalent to independent nearest-even and relative-error tests. -/
theorem fit_iff (size mul div r : Nat) (hd : 0 < div) :
    fit size mul div = some r ↔
      2 ≤ r ∧ r ≤ size ∧ r % 2 = 0 ∧ r * div ≤ size * mul + div ∧
      size * mul < r * div + div ∧
      400 * ((r * div - size * mul) + (size * mul - r * div)) ≤ size * mul := by
  have nearest := nearest_iff (size * mul) div r hd
  unfold fit
  dsimp only
  split
  · rw [Option.some.injEq]
    constructor
    · rintro rfl
      omega
    · intro h
      omega
  · simp only [reduceCtorEq, false_iff]
    intro h
    have eq : nearestEven (size * mul) div = r := by omega
    subst r
    omega

def dimensions (w h : Nat) (sar : Option (Nat × Nat)) : Option (Nat × Nat) := do
  guard (2 ≤ w ∧ w ≤ 8192 ∧ w % 2 = 0 ∧ 2 ≤ h ∧ h ≤ 8192 ∧ h % 2 = 0)
  let some (a, b) := sar | return (w, h)
  guard (0 < a ∧ a ≤ 65535 ∧ 0 < b ∧ b ≤ 65535 ∧ a ≠ b ∧ Nat.Coprime a b)
  if a > b then return (w, ← fit h b a)
  else return (← fit w a b, h)

example : dimensions 960 540 (some (540, 409)) = some (960, 410) := by decide
example : dimensions 1920 1080 (some (540, 409)) = some (1920, 818) := by decide
example : dimensions 960 540 (some (180, 133)) = none := by decide

structure Example where
  width : Nat
  height : Nat
  ratio : Option (Nat × Nat)
  expected : Option (Nat × Nat)
  deriving Lean.ToJson

def cases : List Example :=
  [(2, 2), (320, 180), (400, 400), (720, 576), (960, 540), (540, 960),
    (1280, 720), (1920, 1080), (8192, 8192), (0, 2), (960, 541), (8194, 540)].flatMap fun (w, h) =>
  [none, some (540, 409), some (409, 540), some (16, 15), some (8, 9),
    some (2, 1), some (1, 2), some (401, 400), some (399, 398), some (400, 399),
    some (65535, 65534), some (1, 65535),
    some (65536, 65535), some (1, 1), some (0, 1), some (1, 0), some (4, 2)].map fun sar =>
    ⟨w, h, sar, dimensions w h sar⟩

end bitovp.EditingAspect

def main : IO Unit := IO.println (Lean.toJson bitovp.EditingAspect.cases).compress
