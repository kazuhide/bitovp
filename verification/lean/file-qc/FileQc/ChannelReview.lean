import Lean

open Lean

namespace bitovp.FileQc

structure GainInput where
  integrated : Option Int
  peak : Option Int
  target : Int
  maximum : Int
  deriving FromJson, ToJson

structure GainProjection where
  gain : Int
  integrated : Int
  peak : Int
  deriving ToJson

def channelGain (i p t m : Int) : Int := min (t - i) (m - p)

def GainInput.project (g : GainInput) : Option GainProjection :=
  match g.integrated, g.peak with
  | some i, some p =>
    if -7000 < i ∧ i.natAbs ≤ 100000 ∧ p.natAbs ≤ 100000 ∧
        g.target.natAbs ≤ 100000 ∧ g.maximum.natAbs ≤ 100000 then
      let gain := channelGain i p g.target g.maximum
      some ⟨gain, i + gain, p + gain⟩
    else none
  | _, _ => none

/-- No estimate without both measured inputs. -/
theorem gain_missing (g : GainInput)
    (missing : g.integrated = none ∨ g.peak = none) : g.project = none := by
  rcases missing with h | h
  · simp [GainInput.project, h]
  · cases h' : g.integrated <;> simp [GainInput.project, h', h]

/-- Greatest uniform gain which meets both constraints, in centi-units.
This is not an assertion about a processed or re-encoded file. -/
theorem gain_maximal (i p t m g : Int) :
    g ≤ channelGain i p t m ↔ i + g ≤ t ∧ p + g ≤ m := by
  unfold channelGain
  omega

theorem gain_one_bound_tight (i p t m : Int) :
    i + channelGain i p t m = t ∨ p + channelGain i p t m = m := by
  unfold channelGain
  omega

/-- When two signed waveform bins are compacted, the new interval covers
both. Every tighter lower or upper bound would drop a measured extremum. -/
theorem pcm_compaction_tight (a b c d l u : Int) :
    l ≤ min a c ∧ max b d ≤ u ↔
    (l ≤ a ∧ b ≤ u) ∧ (l ≤ c ∧ d ≤ u) := by
  omega

/-- A peak present in either input bin stays visible at every resolution. -/
theorem peak_compaction (a b threshold : Int) :
    threshold < max a b ↔ threshold < a ∨ threshold < b := by
  omega

end bitovp.FileQc
