import Lean

/-! Inspection timestamps are signed UTC milliseconds. A lock timeout is an
input representing a rolled-back transaction. PostgreSQL scheduling and the
actual timeout are exercised by the worker's integration test. -/
namespace bitovp.InspectionRetention

set_option autoImplicit false
set_option warningAsError true

structure Request where
  cutoffMs : Int
  lockTimeoutMs : Nat
  statementTimeoutMs : Nat
  deriving Lean.ToJson

def request (days : Nat) (now : Int) : Option Request :=
  if days = 0 then none else some ⟨now - (days : Int) * 86400000, 250, 4500⟩

theorem bounded (days : Nat) (now : Int) (r : Request) (h : request days now = some r) :
    0 < r.lockTimeoutMs ∧ r.lockTimeoutMs < r.statementTimeoutMs := by
  unfold request at h
  split at h
  · contradiction
  · cases h
    simp

structure Attempt where
  nowMs : Int
  plan : Option Request
  locked : Bool
  remaining : List Int
  deleted : Option Nat
  deriving Lean.ToJson

def sweep (days : Nat) (now : Int) (locked : Bool) (rows : List Int) : Attempt :=
  match request days now with
  | none => ⟨now, none, locked, rows, some 0⟩
  | some r =>
    if locked then ⟨now, some r, true, rows, none⟩
    else
      let kept := rows.filter (fun t => r.cutoffMs ≤ t)
      ⟨now, some r, false, kept, some (rows.length - kept.length)⟩

theorem disabled (now : Int) (locked : Bool) (rows : List Int) :
    sweep 0 now locked rows = ⟨now, none, locked, rows, some 0⟩ := by rfl

theorem retryAfterTimeout (days : Nat) (h : days ≠ 0) (now later t : Int) (rows : List Int) :
    let failed := sweep days now true rows
    failed.deleted = none ∧ failed.remaining = rows ∧
      (t ∈ (sweep days later false failed.remaining).remaining ↔
        t ∈ rows ∧ later - t ≤ (days : Int) * 86400000) := by
  simp [sweep, request, h]
  omega

structure Trace where
  days : Option Nat
  rows : List Int
  attempts : List Attempt
  deriving Lean.ToJson

def traces : List Trace := Id.run do
  let mut results := []
  for value in [(none : Option Nat), some 0, some 1, some 7, some 3650] do
    let days := value.getD 30
    for now in [(0 : Int), 1800000000123] do
      let boundary := now - (days : Int) * 86400000
      for rows in [[], [boundary - 1, boundary, boundary + 1, boundary - 1]] do
        let blocked := sweep days now true rows
        for delay in [0, 1] do
          let retry := sweep days (now + delay) false blocked.remaining
          let later := sweep days (now + delay + 1) false retry.remaining
          results := ⟨value, rows, [blocked, retry, later]⟩ :: results
  return results

end bitovp.InspectionRetention

def main : IO Unit := IO.println (Lean.toJson bitovp.InspectionRetention.traces).compress
