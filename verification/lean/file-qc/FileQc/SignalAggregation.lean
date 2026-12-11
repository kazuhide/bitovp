import FileQc.Types

namespace bitovp.FileQc

open Lean

structure IdetCounts where
  tff : Nat
  bff : Nat
  progressive : Nat
  undetermined : Nat
  repeatNeither : Nat
  repeatTop : Nat
  repeatBottom : Nat
  deriving Repr, Inhabited, BEq, FromJson, ToJson

def IdetCounts.hasData (counts : IdetCounts) : Bool :=
  counts.tff + counts.bff + counts.progressive + counts.undetermined +
    counts.repeatNeither + counts.repeatTop + counts.repeatBottom > 0

structure IdetSummary where
  pointer : String
  counts : IdetCounts
  deriving FromJson, ToJson

/-- A zero summary is retained until a measurement arrives for the same filter instance. -/
def recordIdet (pointer : String) (counts : IdetCounts) : List IdetSummary → List IdetSummary
  | [] => [⟨pointer, counts⟩]
  | previous :: rest =>
      if previous.pointer = pointer then
        if counts.hasData then ⟨pointer, counts⟩ :: rest else previous :: rest
      else previous :: recordIdet pointer counts rest

theorem idet_selects_nonzero_over_init_zero (pointer : String) (real : IdetCounts)
    (nonzero : real.hasData = true) :
    recordIdet pointer real (recordIdet pointer default []) = [⟨pointer, real⟩] := by
  simp [recordIdet, nonzero]

theorem idet_zero_does_not_erase_summary (pointer : String) (previous : IdetCounts)
    (rest : List IdetSummary) (zero : IdetCounts) (allZero : zero.hasData = false) :
    recordIdet pointer zero (⟨pointer, previous⟩ :: rest) = ⟨pointer, previous⟩ :: rest := by
  simp [recordIdet, allZero]

theorem idet_latest_nonzero_for_pointer (pointer : String) (counts : IdetCounts)
    (summaries : List IdetSummary) (nonzero : counts.hasData = true) :
    ((recordIdet pointer counts summaries).find? (·.pointer == pointer)).map (·.counts) =
      some counts := by
  induction summaries with
  | nil => simp [recordIdet]
  | cons summary rest ih =>
    by_cases same : summary.pointer = pointer
    · simp [recordIdet, same, nonzero]
    · simp [recordIdet, same, ih]

inductive ScanOrder where
  | TFF | BFF | PROGRESSIVE
  deriving Repr, DecidableEq, FromJson, ToJson

/-- A unique winner must meet the confidence threshold among determinate frames. -/
def inferScanOrder (counts : IdetCounts) (minConfidencePct : Nat) : Option ScanOrder :=
  let total := counts.tff + counts.bff + counts.progressive
  let qualifies := fun winner otherA otherB =>
    decide (otherA < winner ∧ otherB < winner ∧ total * minConfidencePct ≤ winner * 100)
  if qualifies counts.tff counts.bff counts.progressive then some .TFF
  else if qualifies counts.bff counts.tff counts.progressive then some .BFF
  else if qualifies counts.progressive counts.tff counts.bff then some .PROGRESSIVE
  else none

structure FieldOrderMismatch where
  containerDecl : Option ScanOrder
  streamDecl : Option ScanOrder
  measured : Option ScanOrder
  deriving Repr, FromJson, ToJson

def orderDisagrees (lhs rhs : Option ScanOrder) : Bool :=
  match lhs, rhs with
  | some a, some b => decide (a ≠ b)
  | _, _ => false

def compareFieldOrders (containerDecl streamDecl measured : Option ScanOrder) :
    Option FieldOrderMismatch :=
  if orderDisagrees containerDecl streamDecl || orderDisagrees containerDecl measured ||
      orderDisagrees streamDecl measured then
    some ⟨containerDecl, streamDecl, measured⟩
  else none

def checkFieldOrderAgreement (containerDecl streamDecl : Option ScanOrder)
    (idetCounts : IdetCounts) (minConfidencePct : Nat) : Option FieldOrderMismatch :=
  compareFieldOrders containerDecl streamDecl (inferScanOrder idetCounts minConfidencePct)

theorem field_order_contradiction_always_detected (containerDecl streamDecl : Option ScanOrder)
    (counts : IdetCounts) (confidence : Nat) :
    (checkFieldOrderAgreement containerDecl streamDecl counts confidence).isSome = true ↔
      orderDisagrees containerDecl streamDecl = true ∨
      orderDisagrees containerDecl (inferScanOrder counts confidence) = true ∨
      orderDisagrees streamDecl (inferScanOrder counts confidence) = true := by
  simp [checkFieldOrderAgreement, compareFieldOrders, Bool.or_eq_true, or_assoc]

theorem idet_zero_is_unmeasured (confidence : Nat) :
    inferScanOrder default confidence = none := by
  change inferScanOrder ⟨0, 0, 0, 0, 0, 0, 0⟩ confidence = none
  simp [inferScanOrder]

structure AstatsMetrics where
  peakCentiDb : Option Int
  rmsCentiDb : Option Int
  dcOffsetMicro : Option Int
  flatFactorMilli : Option Nat
  peakCount : Option Nat
  nanCount : Option Nat
  infCount : Option Nat
  deriving Repr, FromJson, ToJson

structure ChannelStats where
  channel : Nat
  stats : AstatsMetrics
  deriving Repr, FromJson, ToJson

structure LoudnessMetrics where
  integratedCentiLufs : Option Int
  rangeCentiLu : Option Nat
  truePeakCentiDbTp : Option Int
  deriving Repr, FromJson, ToJson

structure PhaseSample where
  atMs : Nat
  correlationMilli : Int
  deriving Repr, FromJson, ToJson

inductive AudioEvent where
  | silenceStart (atMs : Nat)
  | silenceEnd (atMs : Nat)
  | astatsChannel (channel : Nat) (stats : AstatsMetrics)
  | astatsOverall (stats : AstatsMetrics)
  | ebur128Summary (metrics : LoudnessMetrics)
  | phaseSample (sample : PhaseSample)
  | phaseInterval (interval : Interval)
  deriving FromJson, ToJson

inductive VideoEvent where
  | idetSummary (pointer : String) (counts : IdetCounts)
  | blackInterval (interval : Interval)
  | freezeStart (atMs : Nat)
  | freezeEnd (atMs : Nat)
  deriving FromJson, ToJson

inductive DecodeSeverity where
  | ERROR | FATAL
  deriving Repr, FromJson, ToJson

structure DecodeErrorEvidence where
  atMs : Option Nat
  level : DecodeSeverity
  message : String
  deriving Repr, FromJson, ToJson

/-- The adapter supplies normalized events with typed stream indices and sanitized diagnostics. -/
inductive ParserEvent where
  | audio (stream : Nat) (signal : AudioEvent)
  | video (stream : Nat) (signal : VideoEvent)
  | decodeError (error : DecodeErrorEvidence)
  deriving FromJson, ToJson

def ParserEvent.forAudio (stream : Nat) : ParserEvent → Option AudioEvent
  | .audio observed signal => if observed = stream then some signal else none
  | _ => none

def ParserEvent.forVideo (stream : Nat) : ParserEvent → Option VideoEvent
  | .video observed signal => if observed = stream then some signal else none
  | _ => none

/-- A valid observation contributes only its positive-length intersection with the media. -/
private def clipInterval (durationMs : Nat) (interval : Interval) : Option Interval :=
  let startMs := min durationMs interval.startMs
  let endMs := min durationMs interval.endMs
  if startMs < endMs then some ⟨startMs, endMs⟩ else none

private def boundedIntervals (durationMs : Nat) (intervals : List Interval) : List Interval :=
  intervals.filterMap (clipInterval durationMs)

def Interval.withinDuration (durationMs : Nat) (interval : Interval) : Prop :=
  interval.startMs < interval.endMs ∧ interval.endMs ≤ durationMs

private theorem boundedIntervals_within {durationMs : Nat} {intervals : List Interval}
    {interval : Interval} (member : interval ∈ boundedIntervals durationMs intervals) :
    interval.withinDuration durationMs := by
  obtain ⟨unbounded, _, clipped⟩ := List.mem_filterMap.mp member
  simp only [clipInterval] at clipped
  split at clipped
  · rename_i positive
    cases clipped
    exact ⟨positive, Nat.min_le_left _ _⟩
  · simp at clipped

private structure OpenIntervals where
  openStartMs : Option Nat := none
  closedRev : List Interval := []

private def OpenIntervals.start (state : OpenIntervals) (durationMs atMs : Nat) : OpenIntervals :=
  match state.openStartMs with
  | some _ => state
  | none =>
    if atMs < durationMs then { state with openStartMs := some atMs } else state

private def OpenIntervals.stop (state : OpenIntervals) (atMs : Nat) : OpenIntervals :=
  match state.openStartMs with
  | some startMs =>
    if atMs < startMs then state
    else
      { openStartMs := none
        closedRev := if startMs < atMs then ⟨startMs, atMs⟩ :: state.closedRev else state.closedRev }
  | none => state

private theorem out_of_coverage_start_is_ignored (state : OpenIntervals) (durationMs atMs : Nat)
    (outside : durationMs ≤ atMs) : state.start durationMs atMs = state := by
  cases opened : state.openStartMs <;> simp [OpenIntervals.start, opened, Nat.not_lt.mpr outside]

private theorem equal_end_consumes_open_interval (state : OpenIntervals) (atMs : Nat)
    (opened : state.openStartMs = some atMs) :
    state.stop atMs = { state with openStartMs := none } := by
  simp [OpenIntervals.stop, opened]

private def OpenIntervals.finish (state : OpenIntervals) (durationMs : Nat) : List Interval :=
  boundedIntervals durationMs (state.stop durationMs).closedRev.reverse

private theorem open_interval_ends_at_eof (state : OpenIntervals) (startMs durationMs : Nat)
    (opened : state.openStartMs = some startMs) (positive : startMs < durationMs) :
    (⟨startMs, durationMs⟩ : Interval) ∈ state.finish durationMs := by
  simp only [OpenIntervals.finish, OpenIntervals.stop, opened, Nat.not_lt_of_ge (Nat.le_of_lt positive),
    positive, ↓reduceIte]
  apply List.mem_filterMap.mpr
  refine ⟨⟨startMs, durationMs⟩, by simp, ?_⟩
  simp [clipInterval, Nat.min_eq_right (Nat.le_of_lt positive), positive]

structure AudioTrack where
  stream : Nat
  isDolbyE : Bool
  deriving Repr, FromJson, ToJson

structure AudioSignals where
  track : AudioTrack
  silence : List Interval := []
  channels : List ChannelStats := []
  overall : Option AstatsMetrics := none
  loudness : Option LoudnessMetrics := none
  phaseSamples : List PhaseSample := []
  invertedPhase : List Interval := []
  deriving FromJson, ToJson

private structure AudioAccumulator where
  silence : OpenIntervals := {}
  channelsRev : List ChannelStats := []
  overall : Option AstatsMetrics := none
  loudness : Option LoudnessMetrics := none
  phaseSamplesRev : List PhaseSample := []
  invertedPhaseRev : List Interval := []

private def AudioAccumulator.step (durationMs : Nat) (state : AudioAccumulator) :
    AudioEvent → AudioAccumulator
  | .silenceStart atMs => { state with silence := state.silence.start durationMs atMs }
  | .silenceEnd atMs => { state with silence := state.silence.stop atMs }
  | .astatsChannel channel stats =>
    { state with
      channelsRev := ⟨channel, stats⟩ :: state.channelsRev.filter (·.channel != channel) }
  | .astatsOverall stats => { state with overall := some stats }
  | .ebur128Summary metrics => { state with loudness := some metrics }
  | .phaseSample sample => { state with phaseSamplesRev := sample :: state.phaseSamplesRev }
  | .phaseInterval interval => { state with invertedPhaseRev := interval :: state.invertedPhaseRev }

def aggregateAudio (durationMs : Nat) (track : AudioTrack) (events : List ParserEvent) : AudioSignals :=
  if track.isDolbyE then { track }
  else
    let state := (events.filterMap (ParserEvent.forAudio track.stream)).foldl
      (AudioAccumulator.step durationMs) {}
    { track
      silence := state.silence.finish durationMs
      channels := state.channelsRev.reverse
      overall := state.overall
      loudness := state.loudness
      phaseSamples := state.phaseSamplesRev.reverse
      invertedPhase := boundedIntervals durationMs state.invertedPhaseRev.reverse }

private theorem filterMap_eq_nil_of_none {α β : Type} (f : α → Option β) (items : List α)
    (noneForEvery : ∀ item ∈ items, f item = none) : items.filterMap f = [] := by
  induction items with
  | nil => rfl
  | cons first rest ih =>
    rw [List.filterMap_cons, noneForEvery first (by simp)]
    exact ih (fun item member => noneForEvery item (List.mem_cons_of_mem _ member))

theorem stream_isolation (durationMs : Nat) (track : AudioTrack)
    (before inserted after : List ParserEvent)
    (foreign : ∀ event ∈ inserted, event.forAudio track.stream = none) :
    aggregateAudio durationMs track (before ++ inserted ++ after) =
      aggregateAudio durationMs track (before ++ after) := by
  have projected := filterMap_eq_nil_of_none (ParserEvent.forAudio track.stream) inserted foreign
  simp [aggregateAudio, List.filterMap_append, projected]

structure LoudnessBounds where
  minIntegratedCentiLufs : Int
  maxIntegratedCentiLufs : Int
  maxTruePeakCentiDbTp : Option Int
  deriving FromJson, ToJson

inductive LoudnessOutcome where
  | EXCLUDED_DOLBY_E | UNMEASURED | IN_RANGE | OUT_OF_RANGE
  deriving Repr, DecidableEq, FromJson, ToJson

def checkLoudness (track : AudioTrack) (metrics : Option LoudnessMetrics)
    (bounds : LoudnessBounds) : LoudnessOutcome :=
  if track.isDolbyE then .EXCLUDED_DOLBY_E
  else
    match metrics with
    | none => .UNMEASURED
    | some summary =>
      match summary.integratedCentiLufs with
      | none => .UNMEASURED
      | some integrated =>
        if integrated < bounds.minIntegratedCentiLufs || bounds.maxIntegratedCentiLufs < integrated then
          .OUT_OF_RANGE
        else
          match bounds.maxTruePeakCentiDbTp, summary.truePeakCentiDbTp with
          | none, _ => .IN_RANGE
          | some _, none => .UNMEASURED
          | some limit, some actual => if limit < actual then .OUT_OF_RANGE else .IN_RANGE

theorem dolby_e_never_loudness_evaluated (track : AudioTrack) (bounds : LoudnessBounds)
    (metrics : Option LoudnessMetrics) (dolbyE : track.isDolbyE = true) :
    checkLoudness track metrics bounds = .EXCLUDED_DOLBY_E := by
  simp [checkLoudness, dolbyE]

theorem dolby_e_discards_pcm_events (durationMs : Nat) (track : AudioTrack)
    (events : List ParserEvent) (dolbyE : track.isDolbyE = true) :
    aggregateAudio durationMs track events = { track } := by
  simp [aggregateAudio, dolbyE]

structure VideoSignals where
  stream : Nat
  idet : List IdetSummary
  black : List Interval
  freeze : List Interval
  deriving FromJson, ToJson

private structure VideoAccumulator where
  idet : List IdetSummary := []
  blackRev : List Interval := []
  freeze : OpenIntervals := {}

private def VideoAccumulator.step (durationMs : Nat) (state : VideoAccumulator) :
    VideoEvent → VideoAccumulator
  | .idetSummary pointer counts => { state with idet := recordIdet pointer counts state.idet }
  | .blackInterval interval => { state with blackRev := interval :: state.blackRev }
  | .freezeStart atMs => { state with freeze := state.freeze.start durationMs atMs }
  | .freezeEnd atMs => { state with freeze := state.freeze.stop atMs }

def aggregateVideo (durationMs stream : Nat) (events : List ParserEvent) : VideoSignals :=
  let state := (events.filterMap (ParserEvent.forVideo stream)).foldl
    (VideoAccumulator.step durationMs) {}
  { stream
    idet := state.idet
    black := boundedIntervals durationMs state.blackRev.reverse
    freeze := state.freeze.finish durationMs }

theorem video_stream_isolation (durationMs stream : Nat) (before inserted after : List ParserEvent)
    (foreign : ∀ event ∈ inserted, event.forVideo stream = none) :
    aggregateVideo durationMs stream (before ++ inserted ++ after) =
      aggregateVideo durationMs stream (before ++ after) := by
  have projected := filterMap_eq_nil_of_none (ParserEvent.forVideo stream) inserted foreign
  simp [aggregateVideo, List.filterMap_append, projected]

structure DecodeErrors where
  count : Nat := 0
  evidence : List DecodeErrorEvidence := []
  deriving FromJson, ToJson

def aggregateDecodeErrors (events : List ParserEvent) : DecodeErrors :=
  let summarized := events.foldl (fun state event =>
    match event with
    | .decodeError evidence =>
      { count := state.count + 1
        evidence := if state.count < 200 then evidence :: state.evidence else state.evidence }
    | _ => state) ({} : DecodeErrors)
  { summarized with evidence := summarized.evidence.reverse }

structure AggregatedSignals where
  audio : List AudioSignals
  video : List VideoSignals
  decodeErrors : DecodeErrors
  deriving FromJson, ToJson

def aggregateSignals (durationMs : Nat) (audioTracks : List AudioTrack) (videoTracks : List Nat)
    (events : List ParserEvent) : AggregatedSignals :=
  { audio := audioTracks.map (fun track => aggregateAudio durationMs track events)
    video := videoTracks.map (fun stream => aggregateVideo durationMs stream events)
    decodeErrors := aggregateDecodeErrors events }

def AggregatedSignals.intervals (signals : AggregatedSignals) : List Interval :=
  signals.audio.flatMap (fun audio => audio.silence ++ audio.invertedPhase) ++
    signals.video.flatMap (fun video => video.black ++ video.freeze)

theorem all_finalized_intervals_well_formed (durationMs : Nat) (audio : List AudioTrack)
    (video : List Nat) (events : List ParserEvent) (interval : Interval)
    (member : interval ∈ (aggregateSignals durationMs audio video events).intervals) :
    interval.withinDuration durationMs := by
  simp only [AggregatedSignals.intervals, aggregateSignals, List.mem_append,
    List.mem_flatMap, List.mem_map] at member
  rcases member with ⟨_, ⟨track, _, rfl⟩, included⟩ | ⟨_, ⟨stream, _, rfl⟩, included⟩
  · unfold aggregateAudio at included
    split at included
    · simp at included
    · rcases included with silent | phase
      · exact boundedIntervals_within silent
      · exact boundedIntervals_within phase
  · rcases included with black | freeze
    · exact boundedIntervals_within black
    · exact boundedIntervals_within freeze

structure SignalAggregationInput where
  durationMs : Nat
  audioTracks : List AudioTrack
  videoTracks : List Nat
  events : List ParserEvent
  deriving FromJson, ToJson

def SignalAggregationInput.evaluate (input : SignalAggregationInput) : AggregatedSignals :=
  aggregateSignals input.durationMs input.audioTracks input.videoTracks input.events

structure FieldOrderInput where
  containerDecl : Option ScanOrder
  streamDecl : Option ScanOrder
  idetCounts : IdetCounts
  minConfidencePct : Nat
  deriving FromJson, ToJson

def FieldOrderInput.evaluate (input : FieldOrderInput) : Option FieldOrderMismatch :=
  checkFieldOrderAgreement input.containerDecl input.streamDecl input.idetCounts input.minConfidencePct

structure LoudnessInput where
  track : AudioTrack
  metrics : Option LoudnessMetrics
  bounds : LoudnessBounds
  deriving FromJson, ToJson

def LoudnessInput.evaluate (input : LoudnessInput) : LoudnessOutcome :=
  checkLoudness input.track input.metrics input.bounds

end bitovp.FileQc
