import Lean

/-!
Output readiness from the current broadcast's origin read and encoder report.
The TypeScript companion runs the same cases through the production projection.
-/

namespace bitovp.LiveOutputReadiness

set_option autoImplicit false

inductive Output where
  | unknown | awaiting | advancing | stalled
  deriving DecidableEq

inductive Origin where
  | missing | failed | empty | moving | stalled | pastPublish | unrelatedCursor
  | firstRead | legacyAwaiting | legacyEndlist | disappeared | endedEmpty
  deriving DecidableEq

def observation : Origin → Option Output
  | .empty => some .awaiting
  | .moving => some .advancing
  | .stalled => some .stalled
  | .disappeared => some .stalled
  | .endedEmpty => some .stalled
  | _ => none

abbrev fresh (ageMs : Int) : Prop :=
  -5000 ≤ ageMs ∧ ageMs ≤ 90000

def encoderReport : Option Bool → Output
  | some true => .advancing
  | some false => .stalled
  | none => .unknown

def assess (finished : Bool) (age : Option Int)
    (origin : Origin) (report : Option Bool) : Output :=
  if finished then .unknown else
    match age with
    | none => encoderReport report
    | some ageMs =>
      if fresh ageMs
      then (observation origin).getD (encoderReport report)
      else encoderReport report

theorem finishedIsHistorical (age : Option Int) (origin : Origin) (report : Option Bool) :
    assess true age origin report = .unknown := rfl

theorem currentOriginProgressWins (ageMs : Int) (report : Option Bool) (h : fresh ageMs) :
    assess false (some ageMs) .moving report = .advancing := by
  simp [assess, h, observation]

theorem currentOriginDisappearanceWins (ageMs : Int) (report : Option Bool) (h : fresh ageMs) :
    assess false (some ageMs) .disappeared report = .stalled := by
  simp [assess, h, observation]

theorem firstReadDoesNotIndicateProgress (ageMs : Int) :
    assess false (some ageMs) .firstRead none = .unknown := by
  by_cases h : fresh ageMs <;> simp [assess, h, observation, encoderReport]

private theorem reportNeverAwaits (report : Option Bool) :
    encoderReport report ≠ .awaiting := by
  cases report with
  | none => decide
  | some value => cases value <;> decide

theorem onlyFreshOriginAbsenceCanWait (finished : Bool) (age : Option Int)
    (origin : Origin) (report : Option Bool) (h : assess finished age origin report = .awaiting) :
    finished = false ∧ origin = .empty ∧ ∃ ageMs, age = some ageMs ∧ fresh ageMs := by
  cases finished with
  | true => simp [assess] at h
  | false =>
    cases age with
    | none => simp [assess, reportNeverAwaits] at h
    | some ageMs =>
      by_cases current : fresh ageMs
      · have read : assess false (some ageMs) origin report =
            (observation origin).getD (encoderReport report) := by
          change (if fresh ageMs then (observation origin).getD (encoderReport report)
            else encoderReport report) = _
          exact ite_eq_left current
        rw [read] at h
        cases origin <;> simp [observation, reportNeverAwaits] at h
        exact ⟨rfl, rfl, ageMs, rfl, current⟩
      · simp [assess, current, reportNeverAwaits] at h

inductive AlertState where
  | unconfirmed | openAlert | clear
  deriving DecidableEq

inductive Action where
  | providerUnknown | connect | alertUnknown | review | checkOutput | wait | onAir
  deriving DecidableEq

def action (providerKnown inputConnected : Bool) (alerts : AlertState) (output : Output) :
    Action :=
  if !providerKnown then .providerUnknown
  else if !inputConnected then .connect
  else match alerts with
  | .unconfirmed => .alertUnknown
  | .openAlert => .review
  | .clear => match output with
    | .awaiting => .wait
    | .advancing => .onAir
    | _ => .checkOutput

theorem onAirRequiresCurrentProgress (providerKnown inputConnected : Bool)
    (alerts : AlertState) (output : Output)
    (h : action providerKnown inputConnected alerts output = .onAir) :
    providerKnown = true ∧ inputConnected = true ∧ alerts = .clear ∧ output = .advancing := by
  cases providerKnown <;> cases inputConnected <;> cases alerts <;>
    cases output <;> simp [action] at *

private def Origin.key : Origin → String
  | .missing => "missing"
  | .failed => "failed"
  | .empty => "empty"
  | .moving => "moving"
  | .stalled => "stalled"
  | .pastPublish => "pastPublish"
  | .unrelatedCursor => "unrelatedCursor"
  | .firstRead => "firstRead"
  | .legacyAwaiting => "legacyAwaiting"
  | .legacyEndlist => "legacyEndlist"
  | .disappeared => "disappeared"
  | .endedEmpty => "endedEmpty"

private def Output.key : Output → String
  | .unknown => "unknown"
  | .awaiting => "awaiting"
  | .advancing => "advancing"
  | .stalled => "stalled"

private def Action.key : Action → String
  | .providerUnknown => "PROVIDER_UNKNOWN"
  | .connect => "CONNECT_INPUT"
  | .alertUnknown => "ALERTS_UNKNOWN"
  | .review => "REVIEW_ALERTS"
  | .checkOutput => "OUTPUT_UNKNOWN"
  | .wait => "WAIT_FOR_OUTPUT"
  | .onAir => "ON_AIR"

def casesJson : Lean.Json :=
  let ages : List (Option Int) := [none, some (-5001), some (-5000), some 0, some 90000, some 90001]
  let origins := [Origin.missing, .failed, .empty, .moving, .stalled, .pastPublish, .unrelatedCursor,
    .firstRead, .legacyAwaiting, .legacyEndlist, .disappeared, .endedEmpty]
  let cases := [false, true].flatMap fun finished =>
    ages.flatMap fun age => origins.flatMap fun origin =>
      [none, some false, some true].map fun report =>
        let output := assess finished age origin report
        Lean.Json.mkObj [
          ("finished", Lean.toJson finished), ("age", Lean.toJson age),
          ("origin", .str origin.key), ("report", Lean.toJson report),
          ("output", .str output.key),
          ("action", .str (if finished then "START_NEW_RUN" else (action true true .clear output).key))
        ]
  .arr cases.toArray

end bitovp.LiveOutputReadiness

def main : IO Unit := IO.println bitovp.LiveOutputReadiness.casesJson.compress
