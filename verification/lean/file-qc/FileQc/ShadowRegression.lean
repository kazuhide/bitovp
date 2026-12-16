import Lean.Data.Json

open Lean
namespace bitovp.FileQc.Shadow

/-- Integer division of the magnitude, with ties going to the even quotient. -/
def nearest (n d : Nat) : Nat :=
  let q := n / d
  let twice := 2 * (n % d)
  if d < twice ∨ (d = twice ∧ q % 2 = 1) then q + 1 else q

def evenRound (n : Int) (d : Nat) : Int :=
  let q : Int := nearest n.natAbs d
  if n < 0 then -q else q

theorem evenRound_odd (n : Int) (d : Nat) : evenRound (-n) d = -evenRound n d := by
  by_cases h : n = 0
  · subst n
    simp [evenRound, nearest]
  · simp only [evenRound, Int.natAbs_neg]
    split <;> split <;> omega

def centered (first last t : Int) (s : Nat) :=
  evenRound ((t - first) - (last - t)) (2 * s)

theorem centered_reflect (first last t : Int) (s : Nat) :
    centered first last (first + last - t) s = -centered first last t s := by
  unfold centered
  rw [← evenRound_odd]
  congr 1
  omega

theorem centered_range (first last t : Int) (s : Nat)
    (lo : first ≤ t) (hi : t ≤ last) (width : last - first ≤ 200000 * (s : Int))
    (positive : s > 0) : (centered first last t s).natAbs ≤ 100000 := by
  let n := ((t - first) - (last - t)).natAbs
  have h : n ≤ 2 * s * 100000 := by unfold n; omega
  have q := Nat.div_le_of_le_mul h
  have bound : nearest n (2 * s) ≤ 100000 := by
    have rem := Nat.div_add_mod n (2 * s)
    by_cases e : n / (2 * s) = 100000
    · rw [e] at rem
      simp only [nearest]
      split <;> omega
    · simp only [nearest]
      split <;> omega
  unfold centered evenRound
  split <;> simpa using bound

structure Point where
  x : Int
  y : Int
  deriving ToJson, FromJson

structure Sums where
  n : Int
  sx : Int
  sxx : Int
  sy : Int
  syy : Int
  sxy : Int
  deriving ToJson, FromJson

def sums (xs : List Point) : Sums :=
  ⟨xs.length, (xs.map (·.x)).sum, (xs.map fun p => p.x * p.x).sum,
    (xs.map (·.y)).sum, (xs.map fun p => p.y * p.y).sum,
    (xs.map fun p => p.x * p.y).sum⟩

def Sums.vx (s : Sums) := s.n * s.sxx - s.sx * s.sx
def Sums.vy (s : Sums) := s.n * s.syy - s.sy * s.sy
def Sums.cov (s : Sums) := s.n * s.sxy - s.sx * s.sy
def Sums.margin (s : Sums) := 100 * (s.cov * s.cov) - 85 * (s.vx * s.vy)

def Sums.flip (s : Sums) : Sums := { s with sx := -s.sx, sxy := -s.sxy }

private theorem sum_neg (xs : List Point) (f : Point → Int) :
    (xs.map fun p => -f p).sum = -(xs.map f).sum := by
  induction xs with
  | nil => simp
  | cons _ _ ih => simp only [List.map_cons, List.sum_cons, ih]; omega

private theorem sums_reverse (xs : List Point) :
    sums (xs.reverse.map fun p => {p with x := -p.x}) = (sums xs).flip := by
  simp only [sums, Sums.flip, List.length_map, List.length_reverse, List.map_map,
    Function.comp_def, List.map_reverse, List.sum_reverse, Int.neg_mul, Int.mul_neg, Int.neg_neg]
  rw [sum_neg xs (·.x), sum_neg xs (fun p => p.x * p.y)]

def project (first last : Int) (s : Nat) (xs : List Point) : List Point :=
  xs.map fun p => {p with x := centered first last p.x s}

def reflect (first last : Int) (xs : List Point) : List Point :=
  xs.reverse.map fun p => {p with x := first + last - p.x}

/-- The measured y stays with its timestamp. The identity is for an actual
reversed sequence, without assuming the desired relation between moments. -/
theorem projected_reverse (first last : Int) (s : Nat) (xs : List Point) :
    project first last s (reflect first last xs) =
      (project first last s xs).reverse.map fun p => {p with x := -p.x} := by
  simp only [project, reflect, List.map_map, List.map_reverse, Function.comp_def, centered_reflect]

theorem margin_reverse (first last : Int) (s : Nat) (xs : List Point) :
    let a := sums (project first last s xs)
    let b := sums (project first last s (reflect first last xs))
    b.vx = a.vx ∧ b.vy = a.vy ∧ b.cov = -a.cov ∧ b.margin = a.margin := by
  rw [projected_reverse, sums_reverse]
  have flip_cov (a : Sums) : a.flip.cov = -a.cov := by
    simp only [Sums.flip, Sums.cov, Int.mul_neg, Int.neg_mul]
    omega
  simp only [Sums.margin, flip_cov]
  simp [Sums.vx, Sums.vy, Sums.flip, Int.neg_mul_neg]

inductive Mode where
  | frameIndex | rawTick | centeredScaledTick

def Mode.limit : Mode → Nat
  | .frameIndex => 511
  | .rawTick => 200000
  | .centeredScaledTick => 100000

private theorem bounded_sum (xs : List Point) (f : Point → Int) (b : Nat)
    (h : ∀ p ∈ xs, (f p).natAbs ≤ b) : (xs.map f).sum.natAbs ≤ xs.length * b := by
  induction xs with
  | nil => simp
  | cons x xs ih =>
    have hx := h x List.mem_cons_self
    have ht := ih (fun p hp => h p (List.mem_cons_of_mem _ hp))
    simp only [List.map_cons, List.sum_cons, List.length_cons, Nat.succ_mul]
    exact Nat.le_trans (Int.natAbs_add_le ..) (by omega)

def fitsWire (z : Int) : Prop :=
  z.natAbs < 9007199254740992 ∧ z.natAbs < 9223372036854775808

/-- Three coordinate envelopes, including signed centered coordinates. All
products on the wire are safe. The final OLS margin uses unbounded integers. -/
theorem wire_safe (mode : Mode) (xs : List Point) (size : xs.length ≤ 512)
    (x : ∀ p ∈ xs, p.x.natAbs ≤ mode.limit)
    (y : ∀ p ∈ xs, p.y.natAbs ≤ 12000) :
    let r := sums xs
    fitsWire r.n ∧ fitsWire r.sx ∧ fitsWire r.sxx ∧ fitsWire r.sy ∧
    fitsWire r.syy ∧ fitsWire r.sxy := by
  have xx := bounded_sum xs (fun p => p.x * p.x) (mode.limit * mode.limit)
    (fun p hp => by rw [Int.natAbs_mul]; exact Nat.mul_le_mul (x p hp) (x p hp))
  have yy := bounded_sum xs (fun p => p.y * p.y) (12000 * 12000)
    (fun p hp => by rw [Int.natAbs_mul]; exact Nat.mul_le_mul (y p hp) (y p hp))
  have xy := bounded_sum xs (fun p => p.x * p.y) (mode.limit * 12000)
    (fun p hp => by rw [Int.natAbs_mul]; exact Nat.mul_le_mul (x p hp) (y p hp))
  have sx := bounded_sum xs (·.x) mode.limit x
  have sy := bounded_sum xs (·.y) 12000 y
  cases mode <;> simp only [Mode.limit, sums, fitsWire] at * <;> omega

structure Projection where
  first : Int
  last : Int
  divisor : Nat
  points : List Point
  deriving ToJson, FromJson

def Projection.evaluate (p : Projection) : Option Sums :=
  if p.divisor = 0 ∨ p.points.length > 512 ∨ p.last - p.first > 200000 * (p.divisor : Int) ∨
      p.points.any (fun t => t.x < p.first || p.last < t.x || t.y < 0 || t.y > 12000)
    then none
  else some (sums (project p.first p.last p.divisor p.points))

end bitovp.FileQc.Shadow
