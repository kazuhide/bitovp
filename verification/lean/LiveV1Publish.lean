import Lean

/-!
A v1 HLS window model and WebDAV publication order oracle.
Run via node tools/mediapackage-relay/v1-verify.mjs using Lean 4.36.
A sequence number identifies one immutable TS for one variant. The JS
cross-check supplies well-formed graphs and varies windows, failures and
restarts. Parsing, file durability and network transport have separate tests.
-/

namespace bitovp.LiveV1Publish
set_option autoImplicit false

structure Window where
  first : Nat
  width : Nat
  ended : Bool
  discontinuity : Nat
  deriving Lean.ToJson, DecidableEq

def Window.limit (w : Window) : Nat := w.first + w.width

def accepts (prior next : Window) : Bool :=
  if prior.ended then decide (next = prior)
  else decide (prior.first ≤ next.first ∧ prior.limit ≤ next.limit ∧
    (if prior.limit ≤ next.first then prior.discontinuity ≤ next.discontinuity
     else prior.discontinuity = next.discontinuity))

theorem monotonic (prior next : Window) (ok : accepts prior next = true) :
    prior.first ≤ next.first ∧ prior.limit ≤ next.limit := by
  unfold accepts at ok
  split at ok
  · have eq : next = prior := of_decide_eq_true ok
    simp [eq]
  · have h := of_decide_eq_true ok
    exact ⟨h.1, h.2.1⟩

theorem no_discontinuity_regression (prior next : Window)
    (ok : accepts prior next = true) : prior.discontinuity ≤ next.discontinuity := by
  unfold accepts at ok
  split at ok
  · have eq : next = prior := of_decide_eq_true ok
    simp [eq]
  · have h := (of_decide_eq_true ok).2.2
    split at h <;> omega

theorem terminal (prior next : Window) (ended : prior.ended = true)
    (ok : accepts prior next = true) : next = prior := by
  simpa [accepts, ended] using ok

inductive Action where
  | segment | child | parent
  deriving DecidableEq

-- 'completed' advances only when the current operation returns success.
def action (segments children completed : Nat) : Action :=
  if completed < segments then .segment
  else if completed < segments + children then .child
  else .parent

theorem childRequiresSegments (segments children completed : Nat)
    (h : action segments children completed = .child) : segments ≤ completed := by
  unfold action at h
  split at h
  · contradiction
  · omega

theorem parentRequiresChildren (segments children completed : Nat)
    (h : action segments children completed = .parent) : segments + children ≤ completed := by
  unfold action at h
  split at h
  · contradiction
  · split at h
    · contradiction
    · omega

private def actionName : Action → String
  | .segment => "segment"
  | .child => "child"
  | .parent => "parent"

private def windowCases : List Lean.Json := Id.run do
  let mut windows : List Window := []
  for start in [0, 1, 3] do
    for width in [1, 2] do
      for ended in [true, false] do
        for disc in [0, 1] do
          windows := ⟨start, width, ended, disc⟩ :: windows
  return windows.flatMap fun prior => windows.map fun next =>
    Lean.Json.mkObj [
      ("prior", Lean.toJson prior), ("next", Lean.toJson next),
      ("accepted", Lean.toJson (accepts prior next))]

private def traceCases : List Lean.Json :=
  [1, 2, 3].flatMap fun children => [1, 3].flatMap fun width =>
    let count := children * width
    let trace := (List.range (count + children + 1)).map fun step =>
      actionName (action count children step)
    (List.range (trace.length + 1)).map fun successes =>
      let retry := if successes = trace.length then []
        else if successes < count then trace else trace.drop count
      Lean.Json.mkObj [
        ("children", Lean.toJson children), ("width", Lean.toJson width),
        ("successes", Lean.toJson successes),
        ("attempt", Lean.toJson (trace.take (successes + 1))),
        ("retry", Lean.toJson retry)]

def casesJson : Lean.Json :=
  Lean.Json.mkObj [("windows", .arr windowCases.toArray), ("traces", .arr traceCases.toArray)]

end bitovp.LiveV1Publish

def main : IO Unit := IO.println bitovp.LiveV1Publish.casesJson.compress
