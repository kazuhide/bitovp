import Lean

open Lean

namespace bitovp.FileQc

structure ReadingMetrics where
  durationMs : Int
  characters : Int
  longestLine : Int
  lines : Int
  deriving FromJson, ToJson

structure ReadingPolicy where
  minMs : Int
  maxCps : Int
  maxLine : Int
  maxLines : Int
  deriving FromJson, ToJson

structure ReadingInput where
  metrics : ReadingMetrics
  policy : ReadingPolicy
  deriving FromJson, ToJson

structure ReadingFlags where
  short : Bool
  fast : Bool
  wide : Bool
  tall : Bool
  deriving ToJson

def readingFlags (i : ReadingInput) : Option ReadingFlags :=
  let m := i.metrics
  let p := i.policy
  if 1 ≤ m.durationMs ∧ m.durationMs ≤ 9007199254740991 ∧
      0 ≤ m.longestLine ∧ m.longestLine ≤ m.characters ∧ m.characters ≤ 4096 ∧
      1 ≤ m.lines ∧ m.lines ≤ 4096 ∧ 1 ≤ p.minMs ∧ p.minMs ≤ 10000 ∧
      1 ≤ p.maxCps ∧ p.maxCps ≤ 100 ∧ 1 ≤ p.maxLine ∧ p.maxLine ≤ 120 ∧
      1 ≤ p.maxLines ∧ p.maxLines ≤ 10 then
    some ⟨decide (m.durationMs < p.minMs), decide (m.characters * 1000 > p.maxCps * m.durationMs),
      decide (m.longestLine > p.maxLine), decide (m.lines > p.maxLines)⟩
  else none

/-- All four boundaries are inclusive. Reading speed uses the exact product. -/
theorem reading_limits (m : ReadingMetrics) (p : ReadingPolicy) (f : ReadingFlags)
    (accepted : readingFlags ⟨m, p⟩ = some f) :
    (f.short = false ↔ p.minMs ≤ m.durationMs) ∧
    (f.fast = false ↔ m.characters * 1000 ≤ p.maxCps * m.durationMs) ∧
    (f.wide = false ↔ m.longestLine ≤ p.maxLine) ∧
    (f.tall = false ↔ m.lines ≤ p.maxLines) := by
  simp only [readingFlags] at accepted
  split at accepted
  · cases accepted
    simp
  · contradiction

structure ReviewClock where
  startMs : Int
  durationMs : Option Int
  deriving FromJson, ToJson

structure AvInput where
  video : ReviewClock
  audio : ReviewClock
  deriving FromJson, ToJson

structure AvDelta where
  startMs : Int
  endMs : Option Int
  deriving ToJson

def ReviewClock.finish (c : ReviewClock) : Option Int :=
  c.durationMs.bind fun d =>
    if 0 < d ∧ d ≤ 1000000000000 then some (c.startMs + d) else none

def avDelta (i : AvInput) : Option AvDelta :=
  if i.audio.startMs.natAbs ≤ 1000000000000 ∧ i.video.startMs.natAbs ≤ 1000000000000 then
    some ⟨i.audio.startMs - i.video.startMs, match i.audio.finish, i.video.finish with
      | some a, some v => some (a - v)
      | _, _ => none⟩
  else none

theorem av_finish_unknown (c : ReviewClock) :
    c.finish = none ↔ c.durationMs = none ∨
      ∃ d, c.durationMs = some d ∧ (d ≤ 0 ∨ 1000000000000 < d) := by
  cases h : c.durationMs with
  | none => simp [ReviewClock.finish, h]
  | some d => simp [ReviewClock.finish, h]; omega

theorem av_delta_exact (i : AvInput) (o : AvDelta) (accepted : avDelta i = some o) :
    o.startMs = i.audio.startMs - i.video.startMs ∧
    (0 < o.startMs ↔ i.video.startMs < i.audio.startMs) ∧
    (o.startMs = 0 ↔ i.video.startMs = i.audio.startMs) ∧
    (o.endMs = none ↔ i.audio.finish = none ∨ i.video.finish = none) ∧
    (∀ a v, i.audio.finish = some a → i.video.finish = some v → o.endMs = some (a - v)) := by
  unfold avDelta at accepted
  split at accepted
  · cases accepted
    dsimp only
    refine ⟨rfl, by omega, by omega, ?_, ?_⟩
    · cases i.audio.finish <;> cases i.video.finish <;> simp
    · intro a v ha hv
      simp [ha, hv]
  · contradiction

/-- With both durations measured, the end offset includes any difference in duration. -/
theorem av_known_end (i : AvInput) (o : AvDelta) (accepted : avDelta i = some o)
    (a v : Int) (audio : i.audio.durationMs = some a) (video : i.video.durationMs = some v)
    (aValid : 0 < a ∧ a ≤ 1000000000000) (vValid : 0 < v ∧ v ≤ 1000000000000) :
    o.endMs = some (o.startMs + (a - v)) := by
  obtain ⟨start, _, _, _, finish⟩ := av_delta_exact i o accepted
  have ha : i.audio.finish = some (i.audio.startMs + a) := by
    simp [ReviewClock.finish, audio, aValid]
  have hv : i.video.finish = some (i.video.startMs + v) := by
    simp [ReviewClock.finish, video, vValid]
  rw [finish _ _ ha hv, start]
  congr 1
  omega

structure PreviewRgb where
  r : Int
  g : Int
  b : Int
  deriving FromJson, ToJson

def previewLuma (c : PreviewRgb) : Option Int :=
  if 0 ≤ c.r ∧ c.r ≤ 255 ∧ 0 ≤ c.g ∧ c.g ≤ 255 ∧ 0 ≤ c.b ∧ c.b ≤ 255 then
    some ((2126 * c.r + 7152 * c.g + 722 * c.b + 5000) / 10000)
  else none

/-- The result fits a byte. At a half-step the larger code wins. -/
theorem preview_luma_rounding (c : PreviewRgb) (y : Int) (accepted : previewLuma c = some y) :
    0 ≤ y ∧ y ≤ 255 ∧
    -5000 < 10000 * y - (2126 * c.r + 7152 * c.g + 722 * c.b) ∧
    10000 * y - (2126 * c.r + 7152 * c.g + 722 * c.b) ≤ 5000 := by
  unfold previewLuma at accepted
  split at accepted
  · cases accepted
    omega
  · contradiction

theorem preview_luma_neutral (x : Int) (lo : 0 ≤ x) (hi : x ≤ 255) :
    previewLuma ⟨x, x, x⟩ = some x := by
  simp [previewLuma, lo, hi]
  omega

end bitovp.FileQc
