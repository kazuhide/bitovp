import Lean
import WorkOrder

open Lean WorkOrder

structure AssetInput where
  durationMs : Option Nat
  flagged : Bool
  deriving FromJson

structure Input where
  publicRead : Bool
  regions : List String
  allowed : List String
  assets : List AssetInput
  ms : Nat
  weight : Nat
  codecPct : Nat
  kbps : Nat
  passPct : Nat
  equalProcessing : Bool
  sameStorageKind : Bool
  distinctBucket : Bool
  deriving FromJson

structure Output where
  aclChecks : List Bool
  problems : List String
  allMs : Option Nat
  flaggedMs : Option Nat
  bitratePct : Option Nat
  baseMilliMinutes : Option Nat
  coalesce : Bool
  deriving ToJson

def verify (input : Input) : Output :=
  let assets := input.assets.map (fun row => (⟨row.durationMs, row.flagged⟩ : Asset))
  let tier := inputBitratePct input.kbps
  { aclChecks := [false, true].flatMap fun capable =>
      [false, true].flatMap fun privateAcl =>
        [false, true].map fun strict => accessAllowed capable privateAcl strict
    problems := policy input.publicRead input.regions input.allowed
    allMs := aisaDuration assets "ALL"
    flaggedMs := aisaDuration assets "FLAGGED"
    bitratePct := tier
    baseMilliMinutes := tier.map (fun bitrate =>
      baseMilliMinutes input.ms input.weight input.codecPct bitrate input.passPct)
    coalesce := canCoalesce input.equalProcessing input.sameStorageKind input.distinctBucket }

def main : IO UInt32 := do
  let stdin ← IO.getStdin
  let stdout ← IO.getStdout
  let stderr ← IO.getStderr
  let text ← stdin.readToEnd
  match Json.parse text >>= fromJson? (α := List Input) with
  | .error message =>
    stderr.putStrLn message
    pure 1
  | .ok input =>
    stdout.putStrLn (toJson (input.map verify)).compress
    pure 0
