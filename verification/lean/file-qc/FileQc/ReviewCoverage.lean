import Lean

open Lean

namespace bitovp.FileQc

/-- Signed endpoints let the oracle reject negative evidence times explicitly. -/
structure EvidenceInterval where
  startMs : Int
  endMs : Int
  deriving FromJson, ToJson

def orderedEvidence (previous : Int) : List EvidenceInterval → Prop
  | [] => True
  | x :: xs =>
    (previous ≤ x.startMs ∧ x.startMs < x.endMs ∧ x.endMs ≤ 9007199254740991) ∧
    orderedEvidence x.startMs xs

/-- Accumulate only the suffix past the greatest end seen so far. -/
private def scan (previous : Int) (edge total : Nat) : List EvidenceInterval → Option Nat
  | [] => some total
  | x :: xs =>
    if previous ≤ x.startMs ∧ x.startMs < x.endMs ∧ x.endMs ≤ 9007199254740991 then
      scan x.startMs (max edge x.endMs.toNat)
        (total + (x.endMs.toNat - max edge x.startMs.toNat)) xs
    else none

def evidenceDurationMs (xs : List EvidenceInterval) : Option Nat := scan 0 0 0 xs

private theorem scan_rejects (xs : List EvidenceInterval) (previous : Int) (edge total : Nat) :
    scan previous edge total xs = none ↔ ¬ orderedEvidence previous xs := by
  induction xs generalizing previous edge total with
  | nil => simp [scan, orderedEvidence]
  | cons x xs ih =>
    rw [scan, orderedEvidence]
    split
    · rename_i valid
      rw [ih]
      exact ⟨fun bad pair => bad pair.2, fun bad next => bad ⟨valid, next⟩⟩
    · rename_i invalid
      exact ⟨fun _ pair => invalid pair.1, fun _ => rfl⟩

theorem evidence_duration_rejected (xs : List EvidenceInterval) :
    evidenceDurationMs xs = none ↔ ¬ orderedEvidence 0 xs :=
  scan_rejects xs 0 0 0

private theorem starts_after {previous : Int} {xs : List EvidenceInterval}
    (ordered : orderedEvidence previous xs) {x : EvidenceInterval} (member : x ∈ xs) :
    previous ≤ x.startMs := by
  induction xs generalizing previous with
  | nil => contradiction
  | cons y ys ih =>
    obtain ⟨⟨later, _, _⟩, rest⟩ := ordered
    rcases List.mem_cons.mp member with rfl | inside
    · exact later
    · exact Int.le_trans later (ih rest inside)

/-- The witness lists the distinct covered milliseconds at or past the incoming edge.
Only this proof enumerates points. The executable scans each interval once. -/
private theorem scan_exact (xs : List EvidenceInterval) (previous : Int) (edge total : Nat)
    (ordered : orderedEvidence previous xs) :
    ∃ ticks : List Nat, scan previous edge total xs = some (total + ticks.length) ∧
      ticks.Nodup ∧ ∀ t : Nat, t ∈ ticks ↔
        edge ≤ t ∧ ∃ x ∈ xs, x.startMs ≤ (t : Int) ∧ (t : Int) < x.endMs := by
  induction xs generalizing previous edge total with
  | nil => exact ⟨[], by simp [scan]⟩
  | cons x xs ih =>
    obtain ⟨valid, rest⟩ := ordered
    let lo := max edge x.startMs.toNat
    let hi := x.endMs.toNat
    let head := List.range' lo (hi - lo)
    have inHead (t : Nat) :
        t ∈ head ↔ edge ≤ t ∧ x.startMs ≤ (t : Int) ∧ (t : Int) < x.endMs := by
      simp only [head, List.mem_range'_1, lo, hi]
      omega
    obtain ⟨tail, result, unique, inTail⟩ :=
      ih x.startMs (max edge hi) (total + (hi - lo)) rest
    refine ⟨head ++ tail, ?_, ?_, ?_⟩
    · rw [scan, ite_eq_left valid, result]
      simp [head, Nat.add_assoc]
    · apply List.nodup_append.mpr
      refine ⟨List.nodup_range', unique, ?_⟩
      intro a ha b hb
      have left := (inHead a).mp ha
      have right := ((inTail b).mp hb).1
      unfold hi at right
      omega
    · intro t
      rw [List.mem_append, inHead, inTail]
      constructor
      · rintro (⟨past, inside⟩ | ⟨past, y, member, inside⟩)
        · exact ⟨past, x, List.mem_cons_self .., inside⟩
        · exact ⟨Nat.le_trans (Nat.le_max_left ..) past, y, List.mem_cons_of_mem _ member, inside⟩
      · rintro ⟨past, y, member, lower, upper⟩
        rcases List.mem_cons.mp member with rfl | inside
        · exact Or.inl ⟨past, lower, upper⟩
        · by_cases overlap : (t : Int) < x.endMs
          · exact Or.inl ⟨past, Int.le_trans (starts_after rest inside) lower, overlap⟩
          · exact Or.inr ⟨by unfold hi; omega, y, inside, lower, upper⟩

/-- The measured duration counts every covered millisecond exactly once. -/
theorem evidence_duration_exact (xs : List EvidenceInterval) (ordered : orderedEvidence 0 xs) :
    ∃ ticks : List Nat, evidenceDurationMs xs = some ticks.length ∧
      ticks.Nodup ∧ ∀ t : Nat, t ∈ ticks ↔
        ∃ x ∈ xs, x.startMs ≤ (t : Int) ∧ (t : Int) < x.endMs := by
  simpa [evidenceDurationMs] using scan_exact xs 0 0 0 ordered

private theorem scan_safe (xs : List EvidenceInterval) (previous : Int) (edge total result : Nat)
    (bounded : total ≤ edge) (safe : edge ≤ 9007199254740991)
    (success : scan previous edge total xs = some result) : result ≤ 9007199254740991 := by
  induction xs generalizing previous edge total with
  | nil =>
    cases success
    exact Nat.le_trans bounded safe
  | cons x xs ih =>
    rw [scan] at success
    split at success
    · exact ih _ _ _ (by omega) (by omega) success
    · contradiction

/-- The running total never exceeds the furthest endpoint, even with repeated overlaps. -/
theorem evidence_duration_safe (xs : List EvidenceInterval) (result : Nat)
    (success : evidenceDurationMs xs = some result) : result ≤ 9007199254740991 :=
  scan_safe xs 0 0 0 result (Nat.le_refl _) (Nat.zero_le _) success

end bitovp.FileQc
