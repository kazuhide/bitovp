import Lean

open Lean

namespace bitovp.FileQc

/-- Signed sample and zero-based offset in one channel of the selected window. -/
structure PcmPeak where
  sample : Int
  offset : Nat
  deriving ToJson

/-- Prepending a sample moves a strictly larger tail peak one position to the right.
The head wins ties, including silence and opposite signs of equal magnitude. -/
private def prependSample (x : Int) (tail : Option PcmPeak) : Option PcmPeak :=
  some (match tail with
    | none => ⟨x, 0⟩
    | some p => if x.natAbs < p.sample.natAbs then ⟨p.sample, p.offset + 1⟩ else ⟨x, 0⟩)

def pcmPeak (samples : List Int) : Option PcmPeak :=
  samples.foldr prependSample none

theorem pcm_peak_missing (samples : List Int) : pcmPeak samples = none ↔ samples = [] := by
  cases samples <;> simp [pcmPeak, prependSample]

/-- The signed sample occurs at the reported offset. Its magnitude bounds every
sample in the window, and no equal magnitude occurs at an earlier offset. -/
theorem pcm_peak_exact (samples : List Int) (p : PcmPeak) (observed : pcmPeak samples = some p) :
    samples[p.offset]? = some p.sample ∧
    (∀ x ∈ samples, x.natAbs ≤ p.sample.natAbs) ∧
    (∀ i x, samples[i]? = some x → x.natAbs = p.sample.natAbs → p.offset ≤ i) := by
  induction samples generalizing p with
  | nil => contradiction
  | cons x xs ih =>
    change prependSample x (pcmPeak xs) = some p at observed
    cases rest : pcmPeak xs with
    | none =>
      have empty := (pcm_peak_missing xs).mp rest
      rw [rest] at observed
      cases observed
      simp [empty]
    | some q =>
      obtain ⟨present, bounded, first⟩ := ih q rest
      simp only [rest, prependSample] at observed
      split at observed
      · rename_i smaller
        cases observed
        refine ⟨by simpa using present, ?_, ?_⟩
        · intro y member
          rcases List.mem_cons.mp member with rfl | inside
          · exact Nat.le_of_lt smaller
          · exact bounded y inside
        · intro i y atIndex tied
          cases i with
          | zero =>
            simp at atIndex
            subst y
            exact False.elim (Nat.ne_of_lt smaller tied)
          | succ j => exact Nat.succ_le_succ (first j y (by simpa using atIndex) tied)
      · rename_i largest
        cases observed
        refine ⟨rfl, ?_, fun _ _ _ _ => Nat.zero_le _⟩
        intro y member
        rcases List.mem_cons.mp member with rfl | inside
        · exact Nat.le_refl _
        · exact Nat.le_trans (bounded y inside) (Nat.le_of_not_gt largest)

/-- Only a measured window can report silence. -/
theorem pcm_peak_silence (samples : List Int) (p : PcmPeak) (observed : pcmPeak samples = some p) :
    p.sample = 0 ↔ ∀ x ∈ samples, x = 0 := by
  obtain ⟨present, bounded, _⟩ := pcm_peak_exact samples p observed
  constructor
  · intro silent x member
    simpa [silent] using bounded x member
  · intro silent
    exact silent p.sample (List.mem_of_getElem? present)

end bitovp.FileQc
