import FileQc.ReviewCoverage

open Lean

namespace bitovp.FileQc

structure SubtitleTimingInput where
  cues : List EvidenceInterval
  durationMs : Option Int
  deriving FromJson, ToJson

structure SubtitleFlag where
  overlap : Bool
  overrun : Option Bool
  deriving ToJson

structure SubtitleActiveInput where
  cue : EvidenceInterval
  ms : Int
  deriving FromJson, ToJson

def subtitleActive (i : SubtitleActiveInput) : Bool :=
  decide (0 ≤ i.cue.startMs ∧ i.cue.startMs ≤ i.ms ∧ i.ms < i.cue.endMs ∧
    i.cue.endMs ≤ 9007199254740991)

theorem subtitle_active_exact (x : EvidenceInterval) (ms : Int)
    (start : 0 ≤ x.startMs) (finish : x.endMs ≤ 9007199254740991) :
    subtitleActive ⟨x, ms⟩ = true ↔ x.startMs ≤ ms ∧ ms < x.endMs := by
  simp [subtitleActive, start, finish]

private def flags (duration : Option Int) (edge : Int) :
    List EvidenceInterval → List SubtitleFlag
  | [] => []
  | x :: xs =>
    { overlap := decide (x.startMs < edge) || xs.head?.any (fun y => decide (y.startMs < x.endMs))
      overrun := duration.map fun d => decide (d < x.endMs) } ::
      flags duration (max edge x.endMs) xs

/-- Reuse the verified evidence interval validator for ordering and endpoint bounds. -/
def subtitleTiming (i : SubtitleTimingInput) : Option (List SubtitleFlag) :=
  if i.durationMs.all (fun d => decide (0 < d ∧ d ≤ 9007199254740991)) then
    (evidenceDurationMs i.cues).map fun _ => flags i.durationMs 0 i.cues
  else none

private theorem ordered_of_duration {xs : List EvidenceInterval} {n : Nat}
    (accepted : evidenceDurationMs xs = some n) : orderedEvidence 0 xs := by
  apply Classical.byContradiction
  intro invalid
  rw [(evidence_duration_rejected _).mpr invalid] at accepted
  contradiction

private theorem flag_count (duration : Option Int) (edge : Int) (xs : List EvidenceInterval) :
    (flags duration edge xs).length = xs.length := by
  induction xs generalizing edge with
  | nil => rfl
  | cons x xs ih => simp [flags, ih]

theorem subtitle_timing_valid (i : SubtitleTimingInput) :
    (∃ rows, subtitleTiming i = some rows ∧ rows.length = i.cues.length) ↔
    i.durationMs.all (fun d => decide (0 < d ∧ d ≤ 9007199254740991)) = true ∧
    orderedEvidence 0 i.cues := by
  unfold subtitleTiming
  split
  · rename_i valid
    cases result : evidenceDurationMs i.cues with
    | none => simp [(evidence_duration_rejected _).mp result]
    | some n =>
      rw [valid]
      simp [ordered_of_duration result, flag_count]
  · rename_i invalid
    exact ⟨by simp, fun h => (invalid h.1).elim⟩

private theorem bounds {previous : Int} {xs : List EvidenceInterval}
    (ordered : orderedEvidence previous xs) {x : EvidenceInterval} (member : x ∈ xs) :
    previous ≤ x.startMs ∧ x.startMs < x.endMs := by
  induction xs generalizing previous with
  | nil => contradiction
  | cons y ys ih =>
    obtain ⟨⟨later, positive, _⟩, rest⟩ := ordered
    rcases List.mem_cons.mp member with rfl | inside
    · exact ⟨later, positive⟩
    · obtain ⟨lo, hi⟩ := ih rest inside
      exact ⟨Int.le_trans later lo, hi⟩

/-- A later cue intersects the current one exactly when the next start precedes its end. -/
private theorem next_overlap (x : EvidenceInterval) (xs : List EvidenceInterval)
    (ordered : orderedEvidence x.startMs xs) :
    xs.head?.any (fun y => decide (y.startMs < x.endMs)) = true ↔
      ∃ y ∈ xs, x.startMs < y.endMs ∧ y.startMs < x.endMs := by
  cases xs with
  | nil => simp
  | cons y ys =>
    obtain ⟨⟨later, positive, _⟩, rest⟩ := ordered
    simp only [List.head?_cons, Option.any_some, decide_eq_true_eq]
    constructor
    · intro inside
      exact ⟨y, List.mem_cons_self .., Int.lt_of_le_of_lt later positive, inside⟩
    · rintro ⟨z, member, _, inside⟩
      rcases List.mem_cons.mp member with rfl | mem
      · exact inside
      · exact Int.lt_of_le_of_lt (bounds rest mem).1 inside

private theorem flag_at (duration : Option Int) (edge previous : Int)
    (before after : List EvidenceInterval) (x : EvidenceInterval)
    (ordered : orderedEvidence previous (before ++ x :: after)) :
    ∃ row, (flags duration edge (before ++ x :: after))[before.length]? = some row ∧
      (row.overlap = true ↔ x.startMs < edge ∨
        ∃ y ∈ before ++ after, x.startMs < y.endMs ∧ y.startMs < x.endMs) ∧
      row.overrun = duration.map (fun d => decide (d < x.endMs)) := by
  induction before generalizing edge previous with
  | nil =>
    obtain ⟨_, rest⟩ := ordered
    simp only [List.nil_append, List.length_nil, flags, List.getElem?_cons_zero, Option.some.injEq]
    exact ⟨_, rfl, by rw [Bool.or_eq_true, decide_eq_true_eq, next_overlap x after rest], rfl⟩
  | cons y ys ih =>
    obtain ⟨_, rest⟩ := ordered
    have member : x ∈ ys ++ x :: after := List.mem_append_right _ (List.mem_cons_self ..)
    obtain ⟨later, positive⟩ := bounds rest member
    obtain ⟨row, atIndex, overlap, overrun⟩ := ih (max edge y.endMs) y.startMs rest
    refine ⟨row, by simpa only [List.cons_append, List.length_cons, flags,
      List.getElem?_cons_succ] using atIndex, ?_, overrun⟩
    rw [overlap, List.cons_append]
    constructor
    · rintro (prior | ⟨z, mem, inside⟩)
      · by_cases external : x.startMs < edge
        · exact Or.inl external
        · exact Or.inr ⟨y, List.mem_cons_self .., by omega⟩
      · exact Or.inr ⟨z, List.mem_cons_of_mem _ mem, inside⟩
    · rintro (prior | ⟨z, mem, inside⟩)
      · exact Or.inl (by omega)
      · rcases List.mem_cons.mp mem with rfl | tail
        · exact Or.inl (by omega)
        · exact Or.inr ⟨z, tail, inside⟩

/-- Splitting by position preserves equal cues at other positions. Overlap is symmetric,
adjacency is excluded, and a missing duration stays unknown at every position. -/
theorem subtitle_timing_exact (before after : List EvidenceInterval)
    (x : EvidenceInterval) (duration : Option Int) (rows : List SubtitleFlag)
    (accepted : subtitleTiming ⟨before ++ x :: after, duration⟩ = some rows) :
    ∃ row, rows[before.length]? = some row ∧
      (row.overlap = true ↔ ∃ y ∈ before ++ after, x.startMs < y.endMs ∧ y.startMs < x.endMs) ∧
      row.overrun = duration.map (fun d => decide (d < x.endMs)) := by
  simp only [subtitleTiming] at accepted
  split at accepted
  · cases valid : evidenceDurationMs (before ++ x :: after) with
    | none => simp [valid] at accepted
    | some n =>
      have ordered := ordered_of_duration valid
      have nonnegative := (bounds ordered (List.mem_append_right before (List.mem_cons_self ..))).1
      rw [valid] at accepted
      cases accepted
      simpa only [Int.not_lt.mpr nonnegative, false_or] using flag_at duration 0 0 before after x ordered
  · contradiction

structure SubtitleSpeechInput where
  cue : EvidenceInterval
  speech : Option EvidenceInterval
  startToleranceMs : Int
  endToleranceMs : Int
  deriving FromJson, ToJson

structure SubtitleSpeechDelta where
  startMs : Int
  endMs : Int
  startOutside : Bool
  endOutside : Bool
  deriving ToJson

/-- Bound both complete intervals and retain the two independently measured edges. -/
def subtitleSpeechDelta (i : SubtitleSpeechInput) : Option SubtitleSpeechDelta :=
  i.speech.bind fun s =>
    if 0 ≤ i.cue.startMs ∧ i.cue.startMs < i.cue.endMs ∧ i.cue.endMs ≤ 9007199254740991 ∧
        0 ≤ s.startMs ∧ s.startMs < s.endMs ∧ s.endMs ≤ 9007199254740991 ∧
        0 ≤ i.startToleranceMs ∧ i.startToleranceMs ≤ 10000 ∧
        0 ≤ i.endToleranceMs ∧ i.endToleranceMs ≤ 10000 then
      let start := i.cue.startMs - s.startMs
      let finish := i.cue.endMs - s.endMs
      some ⟨start, finish,
        decide (start < -i.startToleranceMs ∨ i.startToleranceMs < start),
        decide (finish < -i.endToleranceMs ∨ i.endToleranceMs < finish)⟩
    else none

/-- A missing alignment cannot be reported as a perfect timing match. -/
theorem subtitle_speech_abstain (i : SubtitleSpeechInput) (unmatched : i.speech = none) :
    subtitleSpeechDelta i = none := by simp [subtitleSpeechDelta, unmatched]

/-- Positive values mean a later subtitle. Equality to either tolerance is in range.
The two deltas reconstruct the difference in duration exactly. -/
theorem subtitle_speech_signed (i : SubtitleSpeechInput) (s : EvidenceInterval)
    (d : SubtitleSpeechDelta) (matchFound : i.speech = some s)
    (accepted : subtitleSpeechDelta i = some d) :
    (0 < d.startMs ↔ s.startMs < i.cue.startMs) ∧
    (0 < d.endMs ↔ s.endMs < i.cue.endMs) ∧
    (d.startOutside = false ↔ s.startMs - i.startToleranceMs ≤ i.cue.startMs ∧
      i.cue.startMs ≤ s.startMs + i.startToleranceMs) ∧
    (d.endOutside = false ↔ s.endMs - i.endToleranceMs ≤ i.cue.endMs ∧
      i.cue.endMs ≤ s.endMs + i.endToleranceMs) ∧
    d.endMs - d.startMs = (i.cue.endMs - i.cue.startMs) - (s.endMs - s.startMs) := by
  simp only [subtitleSpeechDelta, matchFound, Option.bind_some] at accepted
  split at accepted
  · cases accepted
    simp
    omega
  · contradiction

end bitovp.FileQc
