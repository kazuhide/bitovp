import Lean

open Lean

namespace bitovp.FileQc

structure ReviewSlice where
  size : Nat
  start : Nat
  limit : Nat
  deriving FromJson, ToJson

structure ReviewBounds where
  start : Nat
  «end» : Nat
  deriving ToJson

/-- Proxy byte ranges have an inclusive end. No request can read the
    unverified tail, request more than 4 MiB, or escape the file. -/
def ReviewSlice.bytes (r : ReviewSlice) : Option ReviewBounds :=
  if r.start < r.size ∧ r.size ≤ 4563402752 ∧ r.start ≤ r.limit then
    some ⟨r.start, min (r.size - 1) (min r.limit (r.start + 4194303))⟩
  else none

theorem review_slice_bound (r : ReviewSlice) (v : ReviewBounds)
    (h : r.bytes = some v) :
    v.start = r.start ∧ v.start ≤ v.end ∧ v.end < r.size ∧ v.end ≤ r.limit ∧
    v.end + 1 - v.start ≤ 4194304 := by
  unfold ReviewSlice.bytes at h
  split at h
  · have hv := Option.some.inj h
    clear h
    subst v
    simp only [Nat.min_def,true_and]
    split <;> (try split) <;> omega
  · contradiction

structure ChannelWindow where
  durationMs : Nat
  atMs : Nat
  deriving FromJson, ToJson

/-- Audition ranges are half-open and centred on an in-bounds timestamp. -/
def ChannelWindow.bounds (w : ChannelWindow) : Option ReviewBounds :=
  if w.atMs < w.durationMs then
    some ⟨w.atMs - 5000, min (w.atMs + 5000) w.durationMs⟩
  else none

theorem review_audition_bound (w : ChannelWindow) (v : ReviewBounds)
    (h : w.bounds = some v) :
    v.start ≤ w.atMs ∧ w.atMs < v.end ∧ v.end ≤ w.durationMs ∧
    v.end - v.start ≤ 10000 := by
  unfold ChannelWindow.bounds at h
  split at h
  · have hv := Option.some.inj h
    clear h
    subst v
    simp only [Nat.min_def]
    split <;> (try split) <;> omega
  · contradiction

end bitovp.FileQc
