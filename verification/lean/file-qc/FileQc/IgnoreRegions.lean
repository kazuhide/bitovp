import FileQc.Types

namespace bitovp.FileQc

/-- The interval includes its start and excludes its end. -/
def Interval.containsMs (interval : Interval) (point : Nat) : Prop :=
  interval.startMs ≤ point ∧ point < interval.endMs

private def positive (interval : Interval) : Prop :=
  interval.startMs < interval.endMs

private instance (interval : Interval) : Decidable (positive interval) :=
  inferInstanceAs (Decidable (interval.startMs < interval.endMs))

private def within (inner outer : Interval) : Prop :=
  outer.startMs ≤ inner.startMs ∧ inner.endMs ≤ outer.endMs

private def intervalLength (interval : Interval) : Nat :=
  interval.endMs - interval.startMs

private def retain (interval : Interval) : List Interval :=
  if positive interval then [interval] else []

private def leftPart (target cut : Interval) : Interval :=
  ⟨target.startMs, min target.endMs cut.startMs⟩

private def rightPart (target cut : Interval) : Interval :=
  ⟨max target.startMs cut.endMs, target.endMs⟩

private def subtractCut (target cut : Interval) : List Interval :=
  if positive cut then retain (leftPart target cut) ++ retain (rightPart target cut)
  else retain target

/-- Return the surviving positive-length intervals in ascending time order. -/
def subtractIntervals (target : Interval) : List Interval → List Interval
  | [] => retain target
  | cut :: cuts => (subtractCut target cut).flatMap fun part => subtractIntervals part cuts

def totalRemainingMs (intervals : List Interval) : Nat :=
  (intervals.map intervalLength).sum

def maxRemainingRunMs : List Interval → Nat
  | [] => 0
  | interval :: rest => max (intervalLength interval) (maxRemainingRunMs rest)

private theorem mem_retain {piece interval : Interval} :
    piece ∈ retain interval ↔ positive interval ∧ piece = interval := by
  by_cases h : positive interval <;> simp [retain, h]

private theorem within_refl (interval : Interval) : within interval interval :=
  ⟨Nat.le_refl _, Nat.le_refl _⟩

private theorem within_trans {a b c : Interval} (ab : within a b) (bc : within b c) :
    within a c :=
  ⟨Nat.le_trans bc.1 ab.1, Nat.le_trans ab.2 bc.2⟩

private theorem contains_of_within {inner outer : Interval} {point : Nat}
    (bounds : within inner outer) (member : inner.containsMs point) :
    outer.containsMs point := by
  unfold within Interval.containsMs at *
  omega

private theorem retain_contains_interval {inner outer : Interval}
    (nonempty : positive inner) (bounds : within inner outer) :
    ∃ piece ∈ retain outer, within inner piece := by
  refine ⟨outer, mem_retain.mpr ⟨?_, rfl⟩, bounds⟩
  unfold positive within at *
  omega

private theorem subtractCut_sound {piece target cut : Interval}
    (member : piece ∈ subtractCut target cut) :
    positive piece ∧ within piece target ∧ (∀ point, piece.containsMs point → ¬cut.containsMs point) := by
  by_cases valid : positive cut
  · simp only [subtractCut, ite_eq_left valid, List.mem_append, mem_retain] at member
    obtain ⟨nonempty, rfl⟩ | ⟨nonempty, rfl⟩ := member
    · refine ⟨nonempty, ?_, ?_⟩ <;> simp [within, leftPart, Interval.containsMs] <;> omega
    · refine ⟨nonempty, ?_, ?_⟩ <;> simp [within, rightPart, Interval.containsMs] <;> omega
  · simp only [subtractCut, ite_eq_right valid, mem_retain] at member
    obtain ⟨nonempty, rfl⟩ := member
    refine ⟨nonempty, within_refl _, ?_⟩
    unfold positive Interval.containsMs at *
    omega

private theorem subtractCut_preserves_interval {inner target cut : Interval}
    (nonempty : positive inner) (bounds : within inner target)
    (outside : ∀ point, inner.containsMs point → ¬cut.containsMs point) :
    ∃ piece ∈ subtractCut target cut, within inner piece := by
  by_cases valid : positive cut
  · rw [subtractCut, ite_eq_left valid]
    by_cases onLeft : inner.endMs ≤ cut.startMs
    · have fits : within inner (leftPart target cut) := by
        unfold within leftPart at *
        simp
        omega
      obtain ⟨piece, member, fits⟩ := retain_contains_interval nonempty fits
      exact ⟨piece, List.mem_append_left _ member, fits⟩
    · have onRight : cut.endMs ≤ inner.startMs := by
        apply Classical.byContradiction
        intro overlaps
        exact outside (max inner.startMs cut.startMs)
          (by unfold positive Interval.containsMs at *; omega)
          (by unfold positive Interval.containsMs at *; omega)
      have fits : within inner (rightPart target cut) := by
        unfold within rightPart at *
        simp
        omega
      obtain ⟨piece, member, fits⟩ := retain_contains_interval nonempty fits
      exact ⟨piece, List.mem_append_right _ member, fits⟩
  · rw [subtractCut, ite_eq_right valid]
    exact retain_contains_interval nonempty bounds

private theorem subtract_sound {piece target : Interval} {cuts : List Interval}
    (member : piece ∈ subtractIntervals target cuts) :
    positive piece ∧ within piece target ∧
      (∀ cut ∈ cuts, ∀ point, piece.containsMs point → ¬cut.containsMs point) := by
  induction cuts generalizing target with
  | nil =>
    change piece ∈ retain target at member
    obtain ⟨nonempty, rfl⟩ := mem_retain.mp member
    exact ⟨nonempty, within_refl _, by simp⟩
  | cons cut cuts ih =>
    change piece ∈ (subtractCut target cut).flatMap (fun part => subtractIntervals part cuts) at member
    obtain ⟨part, partMember, pieceMember⟩ := List.mem_flatMap.mp member
    obtain ⟨_, partBounds, outsideCut⟩ := subtractCut_sound partMember
    obtain ⟨nonempty, pieceBounds, outsideCuts⟩ := ih pieceMember
    refine ⟨nonempty, within_trans pieceBounds partBounds, ?_⟩
    intro excluded excludedMember point pointMember
    rcases List.mem_cons.mp excludedMember with rfl | restMember
    · exact outsideCut point (contains_of_within pieceBounds pointMember)
    · exact outsideCuts excluded restMember point pointMember

theorem subtract_subset {piece target : Interval} {cuts : List Interval}
    (member : piece ∈ subtractIntervals target cuts) :
    target.startMs ≤ piece.startMs ∧ piece.endMs ≤ target.endMs :=
  (subtract_sound member).2.1

theorem subtract_disjoint_from_cuts {piece target cut : Interval} {cuts : List Interval}
    (pieceMember : piece ∈ subtractIntervals target cuts) (cutMember : cut ∈ cuts)
    (point : Nat) (inside : piece.containsMs point) : ¬cut.containsMs point :=
  (subtract_sound pieceMember).2.2 cut cutMember point inside

private theorem subtract_preserves_interval {inner target : Interval} {cuts : List Interval}
    (nonempty : positive inner) (bounds : within inner target)
    (outside : ∀ cut ∈ cuts, ∀ point, inner.containsMs point → ¬cut.containsMs point) :
    ∃ piece ∈ subtractIntervals target cuts, within inner piece := by
  induction cuts generalizing target with
  | nil => exact retain_contains_interval nonempty bounds
  | cons cut cuts ih =>
    obtain ⟨part, partMember, partBounds⟩ :=
      subtractCut_preserves_interval nonempty bounds (outside cut (List.mem_cons_self ..))
    obtain ⟨piece, pieceMember, pieceBounds⟩ :=
      ih partBounds (fun excluded member => outside excluded (List.mem_cons_of_mem _ member))
    exact ⟨piece, List.mem_flatMap_of_mem partMember pieceMember, pieceBounds⟩

theorem subtract_point_iff {target : Interval} {cuts : List Interval} {point : Nat} :
    (∃ piece ∈ subtractIntervals target cuts, piece.containsMs point) ↔
      target.containsMs point ∧ (∀ cut ∈ cuts, ¬cut.containsMs point) := by
  constructor
  · rintro ⟨piece, member, inside⟩
    exact ⟨contains_of_within (subtract_subset member) inside,
      fun _ cutMember => subtract_disjoint_from_cuts member cutMember point inside⟩
  · rintro ⟨inside, outside⟩
    let singleMs : Interval := ⟨point, point + 1⟩
    have nonempty : positive singleMs := Nat.lt_succ_self point
    have bounds : within singleMs target := by
      change target.startMs ≤ point ∧ point + 1 ≤ target.endMs
      unfold Interval.containsMs at inside
      omega
    have unaffected : ∀ cut ∈ cuts, ∀ x, singleMs.containsMs x → ¬cut.containsMs x := by
      intro cut member x hx
      have same : x = point := by
        change point ≤ x ∧ x < point + 1 at hx
        omega
      subst x
      exact outside cut member
    obtain ⟨piece, member, pieceBounds⟩ := subtract_preserves_interval nonempty bounds unaffected
    exact ⟨piece, member, contains_of_within pieceBounds ⟨Nat.le_refl _, Nat.lt_succ_self _⟩⟩

theorem subtract_empty_iff_covered {target : Interval} {cuts : List Interval} :
    subtractIntervals target cuts = [] ↔
      ∀ point, target.containsMs point → ∃ cut ∈ cuts, cut.containsMs point := by
  classical
  constructor
  · intro empty point inside
    apply Classical.byContradiction
    intro uncovered
    have outside : ∀ cut ∈ cuts, ¬cut.containsMs point :=
      fun cut cutMember pointMember => uncovered ⟨cut, cutMember, pointMember⟩
    obtain ⟨piece, member, _⟩ := subtract_point_iff.mpr ⟨inside, outside⟩
    simp [empty] at member
  · intro covered
    cases h : subtractIntervals target cuts with
    | nil => rfl
    | cons piece rest =>
      have member : piece ∈ subtractIntervals target cuts := by simp [h]
      have inside : piece.containsMs piece.startMs :=
        ⟨Nat.le_refl _, (subtract_sound member).1⟩
      obtain ⟨cut, cutMember, hx⟩ :=
        covered _ (contains_of_within (subtract_subset member) inside)
      exact (subtract_disjoint_from_cuts member cutMember _ inside hx).elim

private theorem subtractCut_disjoint (target cut : Interval) :
    (subtractCut target cut).Pairwise (fun left right => left.endMs ≤ right.startMs) := by
  by_cases valid : positive cut
  · rw [subtractCut, ite_eq_left valid, List.pairwise_append]
    refine ⟨?_, ?_, ?_⟩
    · unfold retain
      split <;> simp
    · unfold retain
      split <;> simp
    · intro left hleft right hright
      obtain ⟨_, rfl⟩ := mem_retain.mp hleft
      obtain ⟨_, rfl⟩ := mem_retain.mp hright
      unfold positive leftPart rightPart at *
      simp
      omega
  · unfold subtractCut retain
    rw [ite_eq_right valid]
    split <;> simp

theorem subtract_pairwise_disjoint (target : Interval) (cuts : List Interval) :
    (subtractIntervals target cuts).Pairwise (fun left right => left.endMs ≤ right.startMs) := by
  induction cuts generalizing target with
  | nil =>
    unfold subtractIntervals retain
    split <;> simp
  | cons cut cuts ih =>
    rw [subtractIntervals, List.pairwise_flatMap]
    refine ⟨fun piece _ => ih piece, ?_⟩
    apply (subtractCut_disjoint target cut).imp
    intro left right ordered a ha b hb
    have ba := subtract_subset ha
    have bb := subtract_subset hb
    omega

private theorem ordered_total_le {startMs endMs : Nat} {intervals : List Interval}
    (ordered : intervals.Pairwise (fun left right => left.endMs ≤ right.startMs))
    (bounds : ∀ interval ∈ intervals,
      startMs ≤ interval.startMs ∧ interval.startMs ≤ interval.endMs ∧ interval.endMs ≤ endMs) :
    totalRemainingMs intervals ≤ endMs - startMs := by
  induction intervals generalizing startMs with
  | nil => simp [totalRemainingMs]
  | cons piece rest ih =>
    obtain ⟨first, sorted⟩ := List.pairwise_cons.mp ordered
    obtain ⟨lo, nonempty, hi⟩ := bounds piece (List.mem_cons_self ..)
    have remaining := ih sorted (startMs := piece.endMs) (fun interval member =>
      ⟨first interval member, (bounds interval (List.mem_cons_of_mem _ member)).2⟩)
    change intervalLength piece + totalRemainingMs rest ≤ endMs - startMs
    unfold intervalLength
    omega

theorem remainder_le_original (target : Interval) (cuts : List Interval) :
    totalRemainingMs (subtractIntervals target cuts) ≤ target.endMs - target.startMs :=
  ordered_total_le (subtract_pairwise_disjoint target cuts) fun _ member =>
    let ⟨nonempty, bounds, _⟩ := subtract_sound member
    ⟨bounds.1, Nat.le_of_lt nonempty, bounds.2⟩

private theorem length_le_remaining_run {piece : Interval} {intervals : List Interval}
    (member : piece ∈ intervals) : intervalLength piece ≤ maxRemainingRunMs intervals := by
  induction intervals with
  | nil => simp at member
  | cons head tail ih =>
    rw [maxRemainingRunMs]
    rcases List.mem_cons.mp member with rfl | restMember
    · exact Nat.le_max_left ..
    · exact Nat.le_trans (ih restMember) (Nat.le_max_right ..)

private theorem remaining_run_le {intervals : List Interval} {limit : Nat}
    (bounds : ∀ piece ∈ intervals, intervalLength piece ≤ limit) :
    maxRemainingRunMs intervals ≤ limit := by
  induction intervals with
  | nil => exact Nat.zero_le _
  | cons head tail ih =>
    rw [maxRemainingRunMs, Nat.max_le]
    exact ⟨bounds head (List.mem_cons_self ..),
      ih (fun piece member => bounds piece (List.mem_cons_of_mem _ member))⟩

private theorem remainder_run_monotone {target : Interval} {cuts extra : List Interval}
    (includes : ∀ point, (∀ cut ∈ extra, ¬cut.containsMs point) →
      (∀ cut ∈ cuts, ¬cut.containsMs point)) :
    maxRemainingRunMs (subtractIntervals target extra) ≤ maxRemainingRunMs (subtractIntervals target cuts) := by
  apply remaining_run_le
  intro piece member
  obtain ⟨nonempty, bounds, outside⟩ := subtract_sound member
  obtain ⟨outer, outerMember, outerBounds⟩ := subtract_preserves_interval nonempty bounds
    (fun cut cutMember point inside =>
      includes point (fun additional additionalMember => outside additional additionalMember point inside) cut cutMember)
  have outerLength := length_le_remaining_run outerMember
  unfold within intervalLength at *
  omega

structure ExplicitIgnore where
  startMs : Nat
  endMs : Nat
  reason : String
  ruleIds : Option (List String)
  deriving Repr, Lean.FromJson, Lean.ToJson

structure IgnoreSpec where
  headMs : Nat
  tailMs : Nat
  explicit : List ExplicitIgnore
  deriving Repr, Lean.FromJson, Lean.ToJson

private def appliesToRule (ruleId : String) (region : ExplicitIgnore) : Bool :=
  nonblank region.reason && (region.ruleIds.map (·.contains ruleId)).getD true

private def clipRegion (durationMs : Nat) (region : ExplicitIgnore) : Interval :=
  ⟨min region.startMs durationMs, min region.endMs durationMs⟩

def ignoreCuts (spec : IgnoreSpec) (durationMs : Nat) (ruleId : String) : List Interval :=
  [⟨0, min spec.headMs durationMs⟩, ⟨durationMs - spec.tailMs, durationMs⟩] ++
    (spec.explicit.filter (appliesToRule ruleId)).map (clipRegion durationMs)

structure IntervalFinding where
  remainingIntervals : List Interval
  totalRemainingMs : Nat
  effectiveDurationMs : Nat
  ignoredByRegion : Bool
  triggers : Bool
  deriving Repr, Lean.FromJson, Lean.ToJson

def classifyIntervalFinding (target : Interval) (minTriggerMs durationMs : Nat)
    (spec : IgnoreSpec) (ruleId : String) : IntervalFinding :=
  let remaining := subtractIntervals target (ignoreCuts spec durationMs ruleId)
  let effective := maxRemainingRunMs remaining
  { remainingIntervals := remaining
    totalRemainingMs := totalRemainingMs remaining
    effectiveDurationMs := effective
    ignoredByRegion := decide (target.startMs < target.endMs) && remaining.isEmpty
    triggers := decide (0 < effective ∧ minTriggerMs ≤ effective) }

theorem wholly_covered_iff_ignored {target : Interval} {minTriggerMs durationMs : Nat}
    {spec : IgnoreSpec} {ruleId : String} (nonempty : target.startMs < target.endMs) :
    (∀ point, target.containsMs point → ∃ cut ∈ ignoreCuts spec durationMs ruleId, cut.containsMs point) ↔
      (classifyIntervalFinding target minTriggerMs durationMs spec ruleId).ignoredByRegion = true ∧
      (classifyIntervalFinding target minTriggerMs durationMs spec ruleId).triggers = false := by
  rw [← subtract_empty_iff_covered]
  constructor
  · intro empty
    simp [classifyIntervalFinding, nonempty, empty, maxRemainingRunMs]
  · intro ⟨ignored, _⟩
    simpa [classifyIntervalFinding, nonempty] using ignored

theorem empty_spec_identity (target : Interval) (minTriggerMs durationMs : Nat) (ruleId : String) :
    (classifyIntervalFinding target minTriggerMs durationMs ⟨0, 0, []⟩ ruleId).effectiveDurationMs =
      target.endMs - target.startMs := by
  by_cases nonempty : target.startMs < target.endMs
  · simp [classifyIntervalFinding, ignoreCuts, subtractIntervals, subtractCut, retain,
      positive, nonempty, maxRemainingRunMs, intervalLength]
  · have reversed : target.endMs ≤ target.startMs := Nat.le_of_not_gt nonempty
    simp [classifyIntervalFinding, ignoreCuts, subtractIntervals, subtractCut, retain,
      positive, nonempty, maxRemainingRunMs, Nat.sub_eq_zero_of_le reversed]

/-- Any additional effective exclusion preserves a previously false trigger. -/
theorem ignore_monotone (target : Interval) (minTriggerMs durationMs : Nat)
    (base extra : IgnoreSpec) (ruleId : String)
    (includes : ignoreCuts base durationMs ruleId ⊆ ignoreCuts extra durationMs ruleId)
    (inactive : (classifyIntervalFinding target minTriggerMs durationMs base ruleId).triggers = false) :
    (classifyIntervalFinding target minTriggerMs durationMs extra ruleId).triggers = false := by
  have less : maxRemainingRunMs (subtractIntervals target (ignoreCuts extra durationMs ruleId)) ≤
      maxRemainingRunMs (subtractIntervals target (ignoreCuts base durationMs ruleId)) :=
    remainder_run_monotone (fun _ outside _ member => outside _ (includes member))
  simp only [classifyIntervalFinding, decide_eq_false_iff_not] at *
  omega

def SameIntervalClassification (first second : IntervalFinding) : Prop :=
  first.ignoredByRegion = second.ignoredByRegion ∧
  first.triggers = second.triggers ∧
  first.effectiveDurationMs = second.effectiveDurationMs ∧
  (∀ point,
    (∃ piece ∈ first.remainingIntervals, piece.containsMs point) ↔
    (∃ piece ∈ second.remainingIntervals, piece.containsMs point))

private theorem classify_invariant_of_same_cuts (target : Interval) (minTriggerMs durationMs : Nat)
    (base other : IgnoreSpec) (ruleId : String)
    (members : ∀ cut, cut ∈ ignoreCuts base durationMs ruleId ↔ cut ∈ ignoreCuts other durationMs ruleId) :
    SameIntervalClassification (classifyIntervalFinding target minTriggerMs durationMs base ruleId)
      (classifyIntervalFinding target minTriggerMs durationMs other ruleId) := by
  have subset : ignoreCuts base durationMs ruleId ⊆ ignoreCuts other durationMs ruleId :=
    fun cut h => (members cut).mp h
  have superset : ignoreCuts other durationMs ruleId ⊆ ignoreCuts base durationMs ruleId :=
    fun cut h => (members cut).mpr h
  have maxEqual :
      maxRemainingRunMs (subtractIntervals target (ignoreCuts base durationMs ruleId)) =
      maxRemainingRunMs (subtractIntervals target (ignoreCuts other durationMs ruleId)) :=
    Nat.le_antisymm
      (remainder_run_monotone (fun _ outside _ member => outside _ (superset member)))
      (remainder_run_monotone (fun _ outside _ member => outside _ (subset member)))
  have emptyEqual :
      (subtractIntervals target (ignoreCuts base durationMs ruleId)).isEmpty =
      (subtractIntervals target (ignoreCuts other durationMs ruleId)).isEmpty := by
    rw [Bool.eq_iff_iff, List.isEmpty_iff, List.isEmpty_iff, subtract_empty_iff_covered,
      subtract_empty_iff_covered]
    exact ⟨fun h pt inside => (h pt inside).imp fun _ hx => ⟨subset hx.1, hx.2⟩,
      fun h pt inside => (h pt inside).imp fun _ hx => ⟨superset hx.1, hx.2⟩⟩
  refine ⟨by simp [classifyIntervalFinding, emptyEqual], by simp [classifyIntervalFinding, maxEqual],
    maxEqual, ?_⟩
  intro point
  simp only [classifyIntervalFinding, subtract_point_iff]
  exact and_congr_right_iff.mpr fun _ => ⟨fun h _ member => h _ (superset member),
    fun h _ member => h _ (subset member)⟩

theorem explicit_order_invariant (target : Interval) (minTriggerMs durationMs : Nat)
    (spec : IgnoreSpec) (other : List ExplicitIgnore) (ruleId : String)
    (permutation : spec.explicit.Perm other) :
    SameIntervalClassification (classifyIntervalFinding target minTriggerMs durationMs spec ruleId)
      (classifyIntervalFinding target minTriggerMs durationMs { spec with explicit := other } ruleId) :=
  classify_invariant_of_same_cuts target minTriggerMs durationMs spec { spec with explicit := other } ruleId
    (fun _ => ((permutation.filter (appliesToRule ruleId)).map (clipRegion durationMs)
      |>.append_left [⟨0, min spec.headMs durationMs⟩, ⟨durationMs - spec.tailMs, durationMs⟩]).mem_iff)

theorem explicit_duplicate_invariant (target : Interval) (minTriggerMs durationMs : Nat)
    (spec : IgnoreSpec) (region : ExplicitIgnore) (ruleId : String) (member : region ∈ spec.explicit) :
    SameIntervalClassification (classifyIntervalFinding target minTriggerMs durationMs spec ruleId)
      (classifyIntervalFinding target minTriggerMs durationMs { spec with explicit := region :: spec.explicit } ruleId) :=
  classify_invariant_of_same_cuts target minTriggerMs durationMs spec
    { spec with explicit := region :: spec.explicit } ruleId (by
      have same (candidate : ExplicitIgnore) :
          candidate ∈ spec.explicit ↔ candidate ∈ region :: spec.explicit := by
        simp only [List.mem_cons]
        exact ⟨Or.inr, fun h => h.elim (· ▸ member) id⟩
      intro cut
      simp only [ignoreCuts, List.mem_append, List.mem_map, List.mem_filter, ← same])

end bitovp.FileQc
