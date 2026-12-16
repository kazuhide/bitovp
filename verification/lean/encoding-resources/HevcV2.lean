import Lean

/-!
HEVCv2 submission on an otherwise valid SDR ladder. A present BCF tag has
already passed the tag grammar. The sibling represents any explicit version
override in a partitioned plan. Actual SDK transport is tested by the worker.
-/
namespace bitovp.HevcV2

set_option autoImplicit false

structure Request where
  useEncoderDefault : Option Bool
  bcfVersion : Option String
  encoderVersion : String
  sibling : Option String
  codec : Option String
  start : Option String
  authorized : Bool
  deriving Lean.ToJson

def ready (r : Request) : Bool :=
  r.authorized && r.start.isNone && (r.codec.isNone || r.codec == some "SMART_PASS")

def pinned (r : Request) : Bool :=
  r.encoderVersion == "3.0.0" && (r.sibling.getD r.encoderVersion == "3.0.0")

/-- Outer none rejects the submission. Inner none emits no BCF override. -/
def route (r : Request) : Option (Option String) :=
  match r.useEncoderDefault, r.bcfVersion with
  | some true, none => if ready r && pinned r then some none else none
  | none, some tag => if ready r then some (some tag) else none
  | _, _ => none

theorem noHeaderIff (r : Request) :
    route r = some none ↔
      r.authorized = true ∧ r.start = none ∧ (r.codec = none ∨ r.codec = some "SMART_PASS") ∧
      r.useEncoderDefault = some true ∧ r.bcfVersion = none ∧ r.encoderVersion = "3.0.0" ∧
      (r.sibling = none ∨ r.sibling = some "3.0.0") := by
  rcases r with ⟨_ | (_ | _), _ | _, _, _ | _, _, _, _⟩ <;>
    simp [route, ready, pinned, Option.getD, and_assoc]

theorem exactOverrideIff (r : Request) (tag : String) :
    route r = some (some tag) ↔
      ready r = true ∧ r.useEncoderDefault = none ∧ r.bcfVersion = some tag := by
  rcases r with ⟨_ | (_ | _), _ | _, _, _, _, _, _⟩ <;>
    simp [route]

structure Example where
  request : Request
  admitted : Bool
  header : Option String
  deriving Lean.ToJson

def cases : List Example := Id.run do
  let mut rows := []
  for useDefault in [none, some false, some true] do
    for tag in [none, some "v2.325.0-461-test"] do
      for version in ["3.0.0", "2.325.0", "3.0.1", "STABLE"] do
        for sibling in [none, some "3.0.0", some "BETA"] do
          for codec in [none, some "SMART_PASS", some "TWO_PASS", some "THREE_PASS"] do
            for start in [none, some "SMART_PASS", some "THREE_PASS"] do
              for authorized in [true, false] do
                let r := Request.mk useDefault tag version sibling codec start authorized
                rows := ⟨r, (route r).isSome, (route r).join⟩ :: rows
  return rows

end bitovp.HevcV2

def main : IO Unit := IO.println (Lean.toJson bitovp.HevcV2.cases).compress
