import Lean

/- Measured incomingBitrate is bytes per second. The model keeps integer
   bits per second until the final decimal rendering. None is not zero. -/
namespace LiveSignals

def measured (bytes : Option Nat) : Option Nat := bytes.map (· * 8)
def lanes (observable : Bool) : List String :=
  ["ingest", "encoder"] ++ (if observable then ["output"] else [])

theorem gap_iff (v : Option Nat) : measured v = none ↔ v = none := by
  cases v <;> simp [measured]

theorem roundtrip (n : Nat) : (measured (some n)).map (· / 8) = some n := by
  simp [measured]

theorem output_iff (visible : Bool) : "output" ∈ lanes visible ↔ visible = true := by
  cases visible <;> decide

structure Example where
  bytes : Option Nat
  bits : Option Nat
  visible : Bool
  labels : List String
  deriving Lean.ToJson

def casesFor (bytes : Option Nat) : List Example :=
  [false, true].map fun v => ⟨bytes, measured bytes, v, lanes v⟩

end LiveSignals

def main : IO Unit := do
  let bytes := [none] ++ ([0, 1, 16_875, 125_000, 391_250, 2_500_000, 4_294_967_296] : List Nat).map some
  IO.println (Lean.toJson (bytes.flatMap LiveSignals.casesFor)).compress
