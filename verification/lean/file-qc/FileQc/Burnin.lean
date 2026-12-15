import Lean

open Lean

namespace bitovp.FileQc

structure BurninWindow where
  «from» : Int
  to : Int
  endMs : Int
  deriving FromJson, ToJson

structure BurninSamples where
  before : Int
  «at» : Int
  after : Int
  deriving ToJson

def BurninWindow.sample (w : BurninWindow) : Option BurninSamples :=
  if 0 ≤ w.from ∧ w.from < w.to ∧ w.to ≤ w.endMs ∧ w.endMs ≤ 9007199254740991 then
    let mid := w.from + (w.to - w.from) / 2
    let step := min 125 ((w.to - w.from - 1) / 4)
    some ⟨mid - step, mid, mid + step⟩
  else none

/-- A cue crossing EOF is rejected. Short cues may repeat a seek target, which
does not establish three distinct decoded frames. -/
theorem burnin_samples_inside (w : BurninWindow) (s : BurninSamples)
    (h : w.sample = some s) :
    0 ≤ w.from ∧ w.from ≤ s.before ∧ s.before ≤ s.at ∧ s.at ≤ s.after ∧
    s.after < w.to ∧ w.to ≤ w.endMs ∧ s.at - s.before = s.after - s.at ∧
    s.after - s.at ≤ 125 ∧ (5 ≤ w.to - w.from → s.before < s.at ∧ s.at < s.after) := by
  unfold BurninWindow.sample at h
  split at h
  · cases h
    dsimp only
    omega
  · contradiction

structure BurninPair where
  widthA : Int
  heightA : Int
  widthB : Int
  heightB : Int
  matched : Bool
  aligned : Bool
  cropped : Bool
  deriving FromJson, ToJson

structure BurninShape where
  wider : Bool
  narrower : Bool
  deriving ToJson

def BurninPair.compare (p : BurninPair) : Option BurninShape :=
  if p.matched ∧ p.aligned ∧ !p.cropped ∧
      1 ≤ p.widthA ∧ p.widthA ≤ 4096 ∧ 1 ≤ p.heightA ∧ p.heightA ≤ 4096 ∧
      1 ≤ p.widthB ∧ p.widthB ≤ 4096 ∧ 1 ≤ p.heightB ∧ p.heightB ≤ 4096 then
    let actual := p.widthB * p.heightA
    let reference := p.widthA * p.heightB
    some ⟨decide (112 * reference < 100 * actual), decide (100 * actual < 88 * reference)⟩
  else none

/-- These are prioritization hints conditional on pixel correspondence. They
cannot prove correspondence, OCR accuracy or a delivery verdict. -/
theorem burnin_shape (p : BurninPair) (s : BurninShape) (h : p.compare = some s) :
    p.matched ∧ p.aligned ∧ p.cropped = false ∧
    ¬(s.wider ∧ s.narrower) ∧
    (p.widthB * p.heightA = p.widthA * p.heightB → s.wider = false ∧ s.narrower = false) := by
  unfold BurninPair.compare at h
  split at h
  · rename_i ok
    cases h
    obtain ⟨hm, ha, hc, hw, _, _, _, _, _, hh, _⟩ := ok
    have positive := Int.mul_pos (show 0 < p.widthA by omega) (show 0 < p.heightB by omega)
    refine ⟨hm, ha, by simpa using hc, ?_, ?_⟩ <;> simp <;> omega
  · contradiction

end bitovp.FileQc
