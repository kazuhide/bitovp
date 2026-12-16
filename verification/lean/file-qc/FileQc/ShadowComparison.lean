import Lean.Data.Json

open Lean
namespace bitovp.FileQc.Shadow

/-- Endpoints, minimum duration and neighbor widths share one exact integer
time base. Each detector provides disjoint half-open intervals on a track. -/
structure Run where
  start : Int
  stop : Int
  deriving FromJson, ToJson

structure Width where
  tick : Int
  prev : Option Nat
  next : Option Nat
  deriving FromJson, ToJson

structure Reconcile where
  left : List Run
  right : List Run
  minimum : Nat
  widths : List Width
  deriving FromJson, ToJson

structure Counts where
  v2Only : Nat := 0
  shadowOnly : Nat := 0
  matched : Nat := 0
  boundaryShift : Nat := 0
  boundaryToleranceUndetermined : Nat := 0
  splitOrMerged : Nat := 0
  splitLeft : Nat := 0
  splitRight : Nat := 0
  deriving ToJson

def Counts.add (a b : Counts) : Counts :=
  ⟨a.v2Only + b.v2Only, a.shadowOnly + b.shadowOnly, a.matched + b.matched,
   a.boundaryShift + b.boundaryShift,
   a.boundaryToleranceUndetermined + b.boundaryToleranceUndetermined,
   a.splitOrMerged + b.splitOrMerged, a.splitLeft + b.splitLeft, a.splitRight + b.splitRight⟩

def Counts.usedLeft (a : Counts) :=
  a.v2Only + a.matched + a.boundaryShift + a.boundaryToleranceUndetermined + a.splitLeft

def Counts.usedRight (a : Counts) :=
  a.shadowOnly + a.matched + a.boundaryShift + a.boundaryToleranceUndetermined + a.splitRight

private theorem add_left (a b : Counts) :
    (a.add b).usedLeft = a.usedLeft + b.usedLeft := by
  simp only [Counts.add, Counts.usedLeft]; omega

private theorem add_right (a b : Counts) :
    (a.add b).usedRight = a.usedRight + b.usedRight := by
  simp only [Counts.add, Counts.usedRight]; omega

private def tolerance (widths : List Width) (a b : Int) : Option Bool := do
  if a = b then return true
  let w ← widths.find? (fun w => w.tick = a)
  let bound ← if a < b then w.next else w.prev
  return (b - a).natAbs ≤ bound

private def pair (first last : Option Bool) : Counts :=
  if first = some false ∨ last = some false then {boundaryShift := 1}
  else if first = none ∨ last = none then {boundaryToleranceUndetermined := 1}
  else {matched := 1}

private theorem pair_used (a b : Option Bool) :
    (pair a b).usedLeft = 1 ∧ (pair a b).usedRight = 1 := by
  unfold pair
  split
  · decide
  · split <;> decide

private structure Group where
  left : List Run
  right : List Run
  stop : Int

private def Group.count (g : Group) (widths : List Width) : Counts :=
  match g.left, g.right with
  | [], ys => {shadowOnly := ys.length}
  | xs, [] => {v2Only := xs.length}
  | [x], [y] => pair (tolerance widths x.start y.start) (tolerance widths x.stop y.stop)
  | xs, ys => {splitOrMerged := 1, splitLeft := xs.length, splitRight := ys.length}

private theorem group_used (g : Group) (w : List Width) :
    (g.count w).usedLeft = g.left.length ∧ (g.count w).usedRight = g.right.length := by
  unfold Group.count
  split
  · simp [Counts.usedLeft, Counts.usedRight, *]
  · simp [Counts.usedLeft, Counts.usedRight, *]
  · simp only [*, List.length_cons, List.length_nil]
    exact pair_used ..
  · simp [Counts.usedLeft, Counts.usedRight]

private structure Event where
  run : Run
  left : Bool

private def Event.le (a b : Event) : Bool :=
  decide (a.run.start < b.run.start ∨
    (a.run.start = b.run.start ∧ (a.run.stop < b.run.stop ∨
      (a.run.stop = b.run.stop ∧ (a.left → b.left)))))

private def canonical (xs : List Event) := xs.mergeSort Event.le

private theorem canonical_perm {xs ys : List Event} (h : xs.Perm ys) :
    canonical xs = canonical ys := by
  have sorted (l : List Event) : (canonical l).Pairwise (fun a b => Event.le a b) := by
    apply List.pairwise_mergeSort
    · intro a b c
      simp only [Event.le, decide_eq_true_eq]
      grind only
    · intro a b
      simp only [Event.le, Bool.or_eq_true, decide_eq_true_eq]
      grind only
  apply List.Perm.eq_of_pairwise _ (sorted xs) (sorted ys)
    ((List.mergeSort_perm xs _).trans (h.trans (List.mergeSort_perm ys _).symm))
  rintro ⟨⟨a, b⟩, c⟩ ⟨⟨d, e⟩, f⟩ _ _
  cases c <;> cases f <;> simp [Event.le] <;> omega

private def Group.single (e : Event) : Group :=
  if e.left then ⟨[e.run], [], e.run.stop⟩ else ⟨[], [e.run], e.run.stop⟩

private def Group.extend (g : Group) (e : Event) : Group :=
  let stop := max g.stop e.run.stop
  if e.left then ⟨e.run :: g.left, g.right, stop⟩ else ⟨g.left, e.run :: g.right, stop⟩

/-- Strict overlap with the running union extends a connected component.
Touching endpoints close the component, including at a shared boundary. -/
private def scan (w : List Width) (g : Group) : List Event → Counts
  | [] => g.count w
  | e :: xs =>
    if e.run.start < g.stop then scan w (g.extend e) xs
    else (g.count w).add (scan w (.single e) xs)

private def sweep (w : List Width) : List Event → Counts
  | [] => {}
  | e :: xs => scan w (.single e) xs

private def leftSize (xs : List Event) := (xs.filter (·.left)).length
private def rightSize (xs : List Event) := (xs.filter (!·.left)).length

private theorem scan_used (w : List Width) (g : Group) (xs : List Event) :
    (scan w g xs).usedLeft = g.left.length + leftSize xs ∧
    (scan w g xs).usedRight = g.right.length + rightSize xs := by
  induction xs generalizing g with
  | nil => simpa [scan, leftSize, rightSize] using group_used g w
  | cons e xs ih =>
    have h := group_used g w
    rw [scan]
    split
    · rw [(ih (g.extend e)).1, (ih (g.extend e)).2]
      cases side : e.left <;> simp [Group.extend, side, leftSize, rightSize] <;> omega
    · rw [add_left, add_right, h.1, h.2, (ih (.single e)).1, (ih (.single e)).2]
      cases side : e.left <;> simp [Group.single, side, leftSize, rightSize] <;> omega

private theorem sweep_used (w : List Width) (xs : List Event) :
    (sweep w xs).usedLeft = leftSize xs ∧ (sweep w xs).usedRight = rightSize xs := by
  cases xs with
  | nil => exact ⟨rfl, rfl⟩
  | cons e xs =>
    have h := scan_used w (.single e) xs
    rw [sweep, h.1, h.2]
    cases side : e.left <;> simp [Group.single, side, leftSize, rightSize] <;> omega

private def eligible (minimum : Nat) (x : Run) := decide ((minimum : Int) ≤ x.stop - x.start)

private def events (l r : List Run) :=
  (l.map fun x => Event.mk x true) ++ (r.map fun x => Event.mk x false)

private theorem canonical_used (l r : List Run) (w : List Width) :
    (sweep w (canonical (events l r))).usedLeft = l.length ∧
    (sweep w (canonical (events l r))).usedRight = r.length := by
  have p := List.mergeSort_perm (events l r) Event.le
  rw [(sweep_used ..).1, (sweep_used ..).2]
  unfold leftSize rightSize canonical
  rw [(p.filter (·.left)).length_eq, (p.filter (!·.left)).length_eq]
  have all (xs : List Run) : (xs.filter fun _ => true) = xs :=
    List.filter_eq_self.mpr (by simp)
  have noneKept (xs : List Run) : (xs.filter fun _ => false) = [] :=
    List.filter_eq_nil_iff.mpr (by simp)
  simp [events, List.filter_map, Function.comp_def, all, noneKept]

structure Reconciliation where
  counts : Counts
  v2ExcludedByMinDurationCount : Nat
  shadowExcludedByMinDurationCount : Nat
  deriving ToJson

def Reconcile.evaluate (i : Reconcile) : Reconciliation :=
  let l := i.left.filter (eligible i.minimum)
  let r := i.right.filter (eligible i.minimum)
  ⟨sweep i.widths (canonical (events l r)), i.left.length - l.length, i.right.length - r.length⟩

theorem both_sides_conserved (i : Reconcile) :
    i.evaluate.counts.usedLeft + i.evaluate.v2ExcludedByMinDurationCount = i.left.length ∧
    i.evaluate.counts.usedRight + i.evaluate.shadowExcludedByMinDurationCount = i.right.length := by
  simp only [Reconcile.evaluate]
  rw [(canonical_used ..).1, (canonical_used ..).2]
  have l := List.length_filter_le (eligible i.minimum) i.left
  have r := List.length_filter_le (eligible i.minimum) i.right
  omega

theorem input_order_independent (a a' b b' : List Run) (minimum : Nat) (widths : List Width)
    (pa : a.Perm a') (pb : b.Perm b') :
    Reconcile.evaluate ⟨a,b,minimum,widths⟩ = Reconcile.evaluate ⟨a',b',minimum,widths⟩ := by
  have l := pa.filter (eligible minimum)
  have r := pb.filter (eligible minimum)
  have p := (l.map fun x => Event.mk x true).append (r.map fun x => Event.mk x false)
  simp only [Reconcile.evaluate, events, canonical_perm p, pa.length_eq, pb.length_eq,
    l.length_eq, r.length_eq]

end bitovp.FileQc.Shadow
