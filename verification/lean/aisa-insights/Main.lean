import AisaInsights

open Lean AisaInsights

structure Probe where
  shot : Window
  scene : Window
  offset : Int
  outer : Box
  inner : Box
  assetDuration : Int
  scoreThousandths : Int
  deriving FromJson

structure Result where
  sampleTime : Option Int
  sharedRange : Option Window
  contains : Bool
  adCandidate : Bool
  deriving ToJson

def check (probe : Probe) : Result :=
  { sampleTime := sampleAt probe.shot probe.offset,
    sharedRange := sharedWindow probe.scene probe.shot,
    contains := containsBox probe.outer probe.inner,
    adCandidate := adCandidate probe.scene.end probe.assetDuration probe.scoreThousandths }

def main : IO UInt32 := do
  let stdin ← IO.getStdin
  let input ← stdin.readToEnd
  match (Json.parse input >>= fromJson? : Except String (Array Probe)) with
  | .ok probes =>
    IO.println (toJson (probes.map check)).compress
    pure 0
  | .error message =>
    let err ← IO.getStderr
    err.putStrLn message
    pure 1
