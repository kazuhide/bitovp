import FileQc

open Lean bitovp.FileQc

private structure Request where
  schemaVersion : Nat
  operation : String
  input : Json
  deriving FromJson, ToJson

private structure IgnoreInput where
  target : Interval
  minTriggerMs : Nat
  durationMs : Nat
  spec : IgnoreSpec
  ruleId : String
  deriving FromJson, ToJson

private structure DeliveryInput where
  formatVersion : Nat
  planCompliant : Bool
  artifactChecks : List ArtifactCheck
  deriving FromJson, ToJson

private structure ArtifactFindingInput where
  outcome : ConstraintOutcome
  configured : Severity
  deriving FromJson, ToJson

private structure VerdictInput where
  findings : List Finding
  remediableRules : List String
  remediationEnabled : Bool
  deriving FromJson, ToJson

private structure PublishInput where
  mode : GateMode
  expected : QcTargetIdentity
  report : Option CompletedQc
  override : Option ReportOverride
  deriving FromJson, ToJson

private structure ProfileInput where
  profile : StandardProfile
  direction : Direction
  deriving FromJson, ToJson

private structure RemediationInput where
  step : RemediationStep
  output : Option QcTargetIdentity
  postQc : Option CompletedQc
  deriving FromJson, ToJson

private structure RemediationOutput where
  nextAttempt : Option Nat
  outputPasses : Bool
  deriving ToJson

private structure RemediationCapacityResult where
  claim : Option RemediationAttemptCounts
  nextRenderAttempt : Option Nat
  refund : Option RemediationAttemptCounts
  deriving ToJson

/-- Canonical records include every field, with null for absent options. Reject misspelled
and unknown fields throughout the request, including nested named event variants. -/
private def decode [FromJson α] [ToJson α] (json : Json) : Except String α := do
  let value ← fromJson? json
  unless toJson value == json do
    throw "expected canonical record fields and variant tags"
  return value

/-- Match the precision of the JSON boundary shared with TypeScript. Exact fractions have
explicit numerator and denominator fields. -/
private partial def hasSafeIntegers : Json → Bool
  | value@(.num _) =>
    match value.getInt? with
    | .ok n => n.natAbs ≤ 9007199254740991
    | .error _ => false
  | .arr values => values.all hasSafeIntegers
  | .obj fields => fields.all fun _ value => hasSafeIntegers value
  | _ => true

private def evaluate [FromJson α] [ToJson α] [ToJson β] (input : Json) (f : α → β) :
    Except String Json :=
  (toJson ∘ f) <$> decode input

private def evaluateSignals (input : Json) : Except String Json := do
  let request : SignalAggregationInput ← decode input
  let audioStreams := request.audioTracks.map (·.stream)
  unless audioStreams.eraseDups.length == audioStreams.length &&
      request.videoTracks.eraseDups.length == request.videoTracks.length do
    throw "duplicate stream in signal inventory"
  return toJson request.evaluate

private def evaluateDelivery (input : Json) : Except String Json := do
  let request : DeliveryInput ← decode input
  match request.formatVersion with
  | 1 =>
    unless request.artifactChecks.isEmpty do throw "formatVersion 1 cannot carry artifact checks"
  | 2 => pure ()
  | _ => throw "unsupported formatVersion"
  return toJson (deliverySpecCompliant request.planCompliant request.artifactChecks)

private def runRequest (json : Json) : Except String Json := do
  let request : Request ← decode json
  unless request.schemaVersion == 1 do throw "unsupported schemaVersion"
  let input := request.input
  match request.operation with
  | "ignoreRegions" => evaluate input fun (i : IgnoreInput) =>
    classifyIntervalFinding i.target i.minTriggerMs i.durationMs i.spec i.ruleId
  | "pinRangeSource" => evaluate input pinRangeSource
  | "chooseAcquisition" => evaluate input chooseAcquisition
  | "acquisitionEvidence" => evaluate input mayAcceptAcquisitionEvidence
  | "admCoverage" => evaluate input AdmCoverage.check
  | "burninSample" => evaluate input BurninWindow.sample
  | "burninShape" => evaluate input BurninPair.compare
  | "reviewDelta" => evaluate input ReviewDeltaInput.evaluate
  | "projectGain" => evaluate input GainInput.project
  | "readingFlags" => evaluate input readingFlags
  | "avDelta" => evaluate input avDelta
  | "previewLuma" => evaluate input previewLuma
  | "evidenceDurationMs" => evaluate input evidenceDurationMs
  | "subtitleTiming" => evaluate input subtitleTiming
  | "subtitleActive" => evaluate input subtitleActive
  | "subtitleSpeechDelta" => evaluate input subtitleSpeechDelta
  | "reviewSlice" => evaluate input ReviewSlice.bytes
  | "channelWindow" => evaluate input ChannelWindow.bounds
  | "reviewFrameStep" => evaluate input ReviewFrameInput.evaluate
  | "pcmExtrema" => evaluate input pcmExtrema
  | "pcmPeak" => evaluate input pcmPeak
  | "sampledFieldOrder" => evaluate input SampledFieldOrderInput.evaluate
  | "artifactConstraint" => evaluate input evaluateArtifactCheck
  | "artifactFinding" => evaluate input fun (i : ArtifactFindingInput) =>
    i.outcome.findingSeverity i.configured
  | "deliverySpec" => evaluateDelivery input
  | "verdict" => evaluate input fun (i : VerdictInput) =>
    computeVerdict i.findings i.remediableRules i.remediationEnabled
  | "publish" => evaluate input fun (i : PublishInput) =>
    allowsPublication i.mode i.expected i.report i.override
  | "beginPromotion" => evaluate input mayBeginFilePromotion
  | "completePublication" => evaluate input mayCompleteFilePublication
  | "firstPublicationConflict" => evaluate input mayRejectFirstPublicationConflict
  | "sceneTransfer" => evaluate input SceneTransfer.classify
  | "sceneDisposition" => evaluate input SceneDecision.classify
  | "sceneOverlap" => evaluate input SceneWindow.overlap
  | "window" => evaluate input inspectWindow
  | "promotionReadiness" => evaluate input promotionReadiness
  | "warningAccepted" => evaluate input warningAccepted
  | "stageGate" => evaluate input stageGateDecision
  | "stagingWake" => evaluate input stagingWakeDecision
  | "aggregateSignals" => evaluateSignals input
  | "shadowProjection" => evaluate input Shadow.Projection.evaluate
  | "shadowEdge" => evaluate input Shadow.EdgeInput.classify
  | "shadowDetector" => evaluate input Shadow.DetectorInput.classify
  | "shadowWindow" => evaluate input Shadow.WindowLog.classify
  | "shadowReconcile" => evaluate input Shadow.Reconcile.evaluate
  | "fieldOrder" => evaluate input FieldOrderInput.evaluate
  | "loudness" => evaluate input LoudnessInput.evaluate
  | "profile" => evaluate input fun (i : ProfileInput) => profileChecks i.profile i.direction
  | "referenceDiff" => evaluate input diffAgainstReference
  | "referenceAudioClock" => evaluate input ReferenceAudioComparison.matches
  | "remediation" => evaluate input fun (i : RemediationInput) =>
    { nextAttempt := nextAttempt i.step
      outputPasses := i.output.any fun output => remediationOutputPasses i.step output i.postQc
      : RemediationOutput }
  | "remediationAvc" => evaluate input planRemediationAvc
  | "remediationAvcOutput" => evaluate input matchesRemediationAvc
  | "remediationCapacity" => evaluate input fun (i : RemediationCapacityInput) =>
    { claim := reserveRemediationAttempt i.current i.maxAttempts
      nextRenderAttempt := reserveRemediationRenderAttempt i.current i.maxAttempts
      refund := refundRemediationCapacityWait i
      : RemediationCapacityResult }
  | _ => throw "unknown operation"

private inductive JsonStringScan where
  | outside
  | text
  | escape
  | codeUnit (remaining value : Nat) (needsLow : Bool)
  | pairBackslash
  | pairU

private def hexValue? (c : Char) : Option Nat :=
  let c := c.toLower
  if '0' ≤ c && c ≤ '9' then some (c.toNat - '0'.toNat)
  else if 'a' ≤ c && c ≤ 'f' then some (c.toNat - 'a'.toNat + 10)
  else none

/-- Reject escaped non-scalar strings before Json.parse can replace a lone surrogate
with a replacement character and conflate distinct values. -/
private def checkSurrogateEscapes (content : String) : Except String Unit := do
  let unpaired := "unpaired UTF-16 surrogate escape in JSON string"
  let mut state := JsonStringScan.outside
  for c in content do
    match state with
    | .outside =>
      if c == '"' then state := .text
    | .text =>
      if c == '"' then state := .outside
      else if c == '\\' then state := .escape
    | .escape =>
      state := if c == 'u' then .codeUnit 4 0 false else .text
    | .codeUnit remaining value needsLow =>
      -- Json.parse reports malformed escapes and all other grammar errors.
      let some digit := hexValue? c | return ()
      let value := value * 16 + digit
      if remaining > 1 then
        state := .codeUnit (remaining - 1) value needsLow
      else
        let high := 0xd800 ≤ value && value < 0xdc00
        let low := 0xdc00 ≤ value && value < 0xe000
        if needsLow then
          unless low do throw unpaired
          state := .text
        else if high then
          state := .pairBackslash
        else
          if low then throw unpaired
          state := .text
    | .pairBackslash =>
      unless c == '\\' do throw unpaired
      state := .pairU
    | .pairU =>
      unless c == 'u' do throw unpaired
      state := .codeUnit 4 0 true
  match state with
  | .pairBackslash | .pairU => throw unpaired
  | _ => pure ()

private def run (content : String) : Except String Json := do
  checkSurrogateEscapes content
  let json ← Json.parse content
  unless hasSafeIntegers json do throw "expected JSON integers in the safe integer range"
  match json with
  | .arr requests =>
    return .arr (← requests.mapIdxM fun index request =>
      (runRequest request).mapError fun message => s!"request[{index}]: {message}")
  | request => runRequest request

def main : IO UInt32 := do
  match run (← (← IO.getStdin).readToEnd) with
  | .ok value =>
    (← IO.getStdout).putStrLn value.compress
    return 0
  | .error message =>
    (← IO.getStderr).putStrLn s!"file QC oracle: {message}"
    return 1
