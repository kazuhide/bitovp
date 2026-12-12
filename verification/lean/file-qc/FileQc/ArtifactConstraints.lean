import FileQc.Types

open Lean

namespace bitovp.FileQc

structure ExactRational where
  num : Int
  den : Nat
  deriving Repr, BEq, FromJson, ToJson

def ExactRational.isWellFormed (value : ExactRational) : Bool :=
  value.den > 0

/-- With positive denominators, cross multiplication gives an exact inclusive comparison. -/
def ExactRational.atMost (left right : ExactRational) : Prop :=
  left.num * (right.den : Int) ≤ right.num * (left.den : Int)

instance (left right : ExactRational) : Decidable (left.atMost right) :=
  inferInstanceAs (Decidable (_ ≤ _))

inductive ArtifactValue where
  | null
  | bool (value : Bool)
  | int (value : Int)
  | rat (value : ExactRational)
  | str (value : String)
  deriving Repr, BEq, FromJson, ToJson

def ArtifactValue.asNumber : ArtifactValue → Option ExactRational
  | .int value => some { num := value, den := 1 }
  | .rat value => some value
  | _ => none

def ArtifactValue.isWellFormed (value : ArtifactValue) : Bool :=
  value.asNumber.all ExactRational.isWellFormed

private def ArtifactValue.sameValue (actual expected : ArtifactValue) : Bool :=
  match actual.asNumber, expected.asNumber with
  | some x, some y => x.num * (y.den : Int) == y.num * (x.den : Int)
  | _, _ => actual == expected

structure ArtifactExpect where
  eq : Option ArtifactValue := none
  notEq : Option ArtifactValue := none
  oneOf : Option (List ArtifactValue) := none
  gte : Option ExactRational := none
  lte : Option ExactRational := none
  regex : Option String := none
  deriving Repr, FromJson, ToJson

structure ArtifactConstraint where
  requireMeasured : Bool
  expect : ArtifactExpect
  deriving Repr, FromJson, ToJson

/-- The measurement adapter supplies the result of matching this pattern against this string. -/
structure RegexEvidence where
  pattern : String
  input : String
  matched : Bool
  deriving Repr, FromJson, ToJson

structure ArtifactCheck where
  actual : Option ArtifactValue
  constraint : ArtifactConstraint
  regexEvidence : Option RegexEvidence
  deriving Repr, FromJson, ToJson

inductive ConstraintFailure where
  | invalidConstraint
  | invalidMeasurement
  | invertedRange
  | mismatch
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

inductive ConstraintOutcome where
  | pass
  | fail (reason : ConstraintFailure)
  | unmeasuredFail
  | skippedOptional
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

private def ArtifactExpect.hasOperator (expect : ArtifactExpect) : Bool :=
  expect.eq.isSome || expect.notEq.isSome || expect.oneOf.isSome ||
    expect.gte.isSome || expect.lte.isSome || expect.regex.isSome

def ArtifactExpect.isWellFormed (expect : ArtifactExpect) : Bool :=
  expect.hasOperator &&
    expect.eq.all ArtifactValue.isWellFormed &&
    expect.notEq.all ArtifactValue.isWellFormed &&
    expect.oneOf.all (fun values => !values.isEmpty && values.all ArtifactValue.isWellFormed) &&
    expect.gte.all ExactRational.isWellFormed &&
    expect.lte.all ExactRational.isWellFormed &&
    expect.regex.all (fun pattern => !pattern.isEmpty)

private def ArtifactExpect.hasInvertedRange (expect : ArtifactExpect) : Bool :=
  match expect.gte, expect.lte with
  | some lo, some hi => !decide (lo.atMost hi)
  | _, _ => false

private def ArtifactExpect.matchesEquality (expect : ArtifactExpect) (actual : ArtifactValue) : Bool :=
  expect.eq.all actual.sameValue &&
    expect.notEq.all (fun expected => !actual.sameValue expected) &&
    expect.oneOf.all (fun choices => choices.any actual.sameValue)

private def ArtifactExpect.matchesRange (expect : ArtifactExpect) (actual : ArtifactValue) : Bool :=
  if expect.gte.isNone && expect.lte.isNone then true
  else
    match actual.asNumber with
    | none => false
    | some value =>
      expect.gte.all (fun lo => decide (lo.atMost value)) &&
        expect.lte.all (fun hi => decide (value.atMost hi))

private def evaluateRegex (actual : ArtifactValue) (pattern : Option String)
    (evidence : Option RegexEvidence) : ConstraintOutcome :=
  match pattern, actual with
  | none, _ => .pass
  | some pattern, .str input =>
    match evidence with
    | none => .unmeasuredFail
    | some observed =>
      if observed.pattern == pattern && observed.input == input then
        if observed.matched then .pass else .fail .mismatch
      else .unmeasuredFail
  | some _, _ => .fail .mismatch

/-- Every configured operator must pass. An absent fact has its own outcome. -/
def evaluateConstraint (actual : Option ArtifactValue) (constraint : ArtifactConstraint)
    (regexEvidence : Option RegexEvidence) : ConstraintOutcome :=
  let expect := constraint.expect
  if !expect.isWellFormed then .fail .invalidConstraint
  else if expect.hasInvertedRange then .fail .invertedRange
  else
    match actual with
    | none => if constraint.requireMeasured then .unmeasuredFail else .skippedOptional
    | some value =>
      if !value.isWellFormed then .fail .invalidMeasurement
      else if !(expect.matchesEquality value && expect.matchesRange value) then .fail .mismatch
      else evaluateRegex value expect.regex regexEvidence

def evaluateArtifactCheck (check : ArtifactCheck) : ConstraintOutcome :=
  evaluateConstraint check.actual check.constraint check.regexEvidence

def ConstraintOutcome.isCompliant : ConstraintOutcome → Bool
  | .pass | .skippedOptional => true
  | .fail _ | .unmeasuredFail => false

/-- Unavailable or invalid measurements block. Advisory severity is for observed differences. -/
def ConstraintOutcome.findingSeverity (outcome : ConstraintOutcome)
    (configured : Severity) : Option Severity :=
  match outcome with
  | .pass | .skippedOptional => none
  | .fail .mismatch => some configured
  | .fail _ | .unmeasuredFail =>
    match configured with
    | .FATAL => some .FATAL
    | _ => some .ERROR

theorem unmeasured_constraint_is_blocking (configured : Severity) :
    ConstraintOutcome.unmeasuredFail.findingSeverity configured = some .ERROR ∨
    ConstraintOutcome.unmeasuredFail.findingSeverity configured = some .FATAL := by
  cases configured <;> decide

theorem measured_mismatch_retains_severity (configured : Severity) :
    (ConstraintOutcome.fail .mismatch).findingSeverity configured = some configured := rfl

def deliverySpecCompliant (planCompliant : Bool) (checks : List ArtifactCheck) : Bool :=
  planCompliant && checks.all (fun check => (evaluateArtifactCheck check).isCompliant)

theorem missing_with_requireMeasured_always_fails (constraint : ArtifactConstraint)
    (evidence : Option RegexEvidence) (required : constraint.requireMeasured = true) :
    (evaluateConstraint none constraint evidence).isCompliant = false := by
  simp [evaluateConstraint, required]
  split
  next => rfl
  next => split <;> rfl

theorem eq_missing_never_passes (constraint : ArtifactConstraint) (evidence : Option RegexEvidence) :
    evaluateConstraint none constraint evidence ≠ .pass := by
  simp [evaluateConstraint]
  split <;> simp_all
  split <;> simp_all
  split <;> simp_all

theorem measured_null_matches_eq_null (requireMeasured : Bool) (evidence : Option RegexEvidence) :
    evaluateConstraint (some .null)
      { requireMeasured, expect := { eq := some .null } } evidence = .pass := by
  rfl

theorem inverted_range_always_fails (constraint : ArtifactConstraint) (actual : Option ArtifactValue)
    (evidence : Option RegexEvidence) (lo hi : ExactRational)
    (hasLo : constraint.expect.gte = some lo) (hasHi : constraint.expect.lte = some hi)
    (inverted : ¬lo.atMost hi) :
    ∃ reason, evaluateConstraint actual constraint evidence = .fail reason := by
  simp [evaluateConstraint, ArtifactExpect.hasInvertedRange, hasLo, hasHi, inverted]
  split <;> simp

theorem range_sound_and_complete (lo hi actual : ExactRational) (evidence : Option RegexEvidence)
    (validLo : lo.isWellFormed = true) (validHi : hi.isWellFormed = true)
    (validActual : actual.isWellFormed = true) (ordered : lo.atMost hi) :
    evaluateConstraint (some (.rat actual))
      { requireMeasured := true, expect := { gte := some lo, lte := some hi } } evidence = .pass ↔
        lo.atMost actual ∧ actual.atMost hi := by
  simp [evaluateConstraint, ArtifactExpect.isWellFormed, ArtifactExpect.hasOperator,
    ArtifactExpect.hasInvertedRange, ArtifactExpect.matchesEquality, ArtifactExpect.matchesRange,
    ArtifactValue.isWellFormed, ArtifactValue.asNumber, evaluateRegex,
    validLo, validHi, validActual, ordered]

private theorem regex_result_matches_evidence (value pattern : String)
    (evidence : Option RegexEvidence) :
    evaluateRegex (.str value) (some pattern) evidence = .pass ↔
      ∃ row, evidence = some row ∧ row.pattern = pattern ∧ row.input = value ∧ row.matched = true := by
  cases evidence with
  | none => simp [evaluateRegex]
  | some _ =>
    simp [evaluateRegex]
    split <;> simp_all

theorem regex_pass_requires_matching_evidence (constraint : ArtifactConstraint)
    (value pattern : String) (evidence : Option RegexEvidence)
    (configured : constraint.expect.regex = some pattern)
    (passed : evaluateConstraint (some (.str value)) constraint evidence = .pass) :
    ∃ row, evidence = some row ∧ row.pattern = pattern ∧ row.input = value ∧ row.matched = true := by
  apply (regex_result_matches_evidence value pattern evidence).mp
  simp [evaluateConstraint, configured, ArtifactValue.isWellFormed, ArtifactValue.asNumber] at passed
  split at passed <;> simp_all
  split at passed <;> simp_all
  split at passed <;> simp_all

theorem v1_embedding_preserves_plan_verdict (planCompliant : Bool) :
    deliverySpecCompliant planCompliant [] = planCompliant := by
  simp [deliverySpecCompliant]

end bitovp.FileQc
