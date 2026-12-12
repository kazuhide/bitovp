import VodOperations

open Lean bitovp.VodOperations

private def execute (source : String) : Except String (Option Projection) := do
  let request : Request ← fromJson? (← Json.parse source)
  if request.schemaVersion != 1 then throw "unsupported schema version"
  if request.toMs ≤ request.fromMs then throw "time range must have a positive duration"
  return project request

def main : IO UInt32 := do
  match execute (← (← IO.getStdin).getLine) with
  | .ok projection =>
    (← IO.getStdout).putStrLn (toJson projection).compress
    return 0
  | .error message =>
    (← IO.getStderr).putStrLn message
    return 1
