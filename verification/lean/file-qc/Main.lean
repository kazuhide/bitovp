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
  | "artifactConstraint" => evaluate input evaluateArtifactCheck
  | "deliverySpec" => evaluateDelivery input
  | "verdict" => evaluate input fun (i : VerdictInput) =>
    computeVerdict i.findings i.remediableRules i.remediationEnabled
  | "publish" => evaluate input fun (i : PublishInput) =>
    allowsPublication i.mode i.expected i.report i.override
  | "aggregateSignals" => evaluateSignals input
  | "fieldOrder" => evaluate input FieldOrderInput.evaluate
  | "loudness" => evaluate input LoudnessInput.evaluate
  | "profile" => evaluate input fun (i : ProfileInput) => profileChecks i.profile i.direction
  | "referenceDiff" => evaluate input diffAgainstReference
  | "remediation" => evaluate input fun (i : RemediationInput) =>
    { nextAttempt := nextAttempt i.step
      outputPasses := i.output.any fun output => remediationOutputPasses i.step output i.postQc
      : RemediationOutput }
  | _ => throw "unknown operation"

private def run (content : String) : Except String Json := do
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
