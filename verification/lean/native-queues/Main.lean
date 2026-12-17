import Lean.Data.Json

/- The journal identifies a queue by both consumer and name. Redis
   identifies it by name. Compare sets, allowing duplicate observations. -/
abbrev Binding := String × String
def legacy : List Binding := [
  ("usageStatistics", "usage-statistics"), ("orchestrator", "encoding-orchestrator"),
  ("liveChannel", "live-channel-lifecycle"), ("vmafRunner", "vmaf-runner"),
  ("feederManager", "feeder-manager"), ("storageInspect", "storage-inspect"),
  ("notify", "notify-dispatch"), ("startupProbe", "startup-probe"),
  ("slateNormalize", "slate-normalize"), ("vodInputPreview", "vod-input-preview")]
def current : List Binding := ("verifiedWebhook", "verified-webhook-inbox") :: legacy

def sameSet [BEq α] (xs ys : List α) : Bool :=
  xs.all (ys.contains ·) && ys.all (xs.contains ·)

inductive Release where
  | old | inbox | unknown
  deriving DecidableEq, Repr

def classify (xs : List Binding) : Release :=
  if xs.length == legacy.length && sameSet xs legacy then .old
  else if xs.length == current.length && sameSet xs current then .inbox
  else .unknown

def ready (source journal : List Binding) (redis : List String) : Bool :=
  decide (classify source ≠ .unknown) && sameSet source journal &&
    sameSet (source.map Prod.snd) redis

theorem readyRequiresEverySource (source journal : List Binding) (redis : List String)
    (ok : ready source journal redis = true) (b : Binding) (h : b ∈ source) :
    b ∈ journal ∧ b.2 ∈ redis := by
  simp only [ready, sameSet, Bool.and_eq_true, List.all_eq_true] at ok
  have j := ok.1.2.1 b h
  have r := ok.2.1 b.2 (List.mem_map.mpr ⟨b, h, rfl⟩)
  exact ⟨List.contains_iff_mem.mp j, List.contains_iff_mem.mp r⟩

theorem readyRejectsUnknown (source journal : List Binding) (redis : List String)
    (h : classify source = .unknown) : ready source journal redis = false := by
  simp [ready, h]

theorem readyHasNoExtraRedisQueues (source journal : List Binding) (redis : List String)
    (ok : ready source journal redis = true) (q : String) (h : q ∈ redis) :
    q ∈ source.map Prod.snd := by
  simp only [ready, sameSet, Bool.and_eq_true, List.all_eq_true] at ok
  exact List.contains_iff_mem.mp (ok.2.2 q h)

/-- The protected scanner must cover both releases, even when restoring the old one.
    If the inbox scanner exists, its evidence remains required on old → old. -/
def scan (a b : Release) (inboxInstalled : Bool) : Option Release :=
  match a, b, inboxInstalled with
  | .unknown, _, _ | _, .unknown, _ => none
  | _, _, true => some .inbox
  | .old, .old, false => some .old
  | _, _, false => none

theorem rollbackSymmetry (a b : Release) (installed : Bool) :
    scan a b installed = scan b a installed := by
  cases a <;> cases b <;> cases installed <;> rfl

theorem noLegacyScanOfInbox (a b : Release) (installed : Bool)
    (h : scan a b installed = some .old) :
    a = .old ∧ b = .old ∧ installed = false := by
  cases a <;> cases b <;> cases installed <;> simp_all [scan]

structure Evidence where
  source : List Binding
  target : List Binding
  journal : List Binding
  redis : List String
  inboxInstalled : Bool
  deriving Lean.FromJson

def check (e : Evidence) : Lean.Json :=
  let a := classify e.source
  let b := classify e.target
  let queues := match scan a b e.inboxInstalled with
    | some .old => legacy
    | some .inbox => current
    | _ => []
  Lean.Json.mkObj [
    ("ready", Lean.toJson (ready e.source e.journal e.redis)),
    ("scan", Lean.toJson (queues.map Prod.snd))]

def validOrganization (id : String) : Bool :=
  match id.splitOn "-" with
  | [a, b, c, d, e] =>
    [a.length, b.length, c.length, d.length, e.length] == [8, 4, 4, 4, 12] &&
    "12345678".contains c.front && "89ab".contains d.front &&
    [a, b, c, d, e].all (fun s => s.toList.all (fun x => x.isDigit || ('a' ≤ x && x ≤ 'f')))
  | _ => false

/-- Success leaves one second of jitter. A usage retry may consume any
    positive number of milliseconds strictly below six hours. -/
def sweepCap (key : String) : Option Int := do
  let ["bitovp", "sweep", "v1", org, name] := key.splitOn ":" | none
  guard (validOrganization org)
  match name with
  | "operation-attempts" => some (60 * 60 * 1000 - 1000)
  | "history" | "inspection" => some (60 * 1000 - 1000)
  | "watch-poll" => some (30 * 1000 - 1000)
  | "library-analysis" | "origin" => some (10 * 1000 - 1000)
  | "usage" => some (6 * 60 * 60 * 1000 - 1)
  | _ => none

structure Sweep where
  key : String
  kind : String
  value : String
  ttl : Lean.Json
  deriving Lean.FromJson

def idleSweep (s : Sweep) : Bool :=
  match sweepCap s.key, s.ttl.getInt?.toOption with
  | some cap, some ms => decide (s.kind = "string" ∧ s.value = "idle" ∧ 0 < ms ∧ ms ≤ cap)
  | _, _ => false

theorem idleRequiresBoundedCooldown (s : Sweep) (ok : idleSweep s = true) :
    s.kind = "string" ∧ s.value = "idle" ∧
    ∃ cap ms : Int, sweepCap s.key = some cap ∧ s.ttl.getInt?.toOption = some ms ∧
      0 < ms ∧ ms ≤ cap := by
  cases hc : sweepCap s.key <;> cases ht : s.ttl.getInt?.toOption <;> simp_all [idleSweep]

/-- Reconstruct the complete key. A numeric parse alone would allow aliases
    such as a leading zero or a different tenant namespace. -/
def counterKey (org : String) (bucket : Nat) : String :=
  "bitovp:webhook-outcomes:v1:" ++ org ++ ":" ++ toString bucket

def recentCounterKey (key : String) (hour : Nat) : Bool :=
  let parts := key.splitOn ":"
  let org := parts[3]?.getD ""
  let bucket := (parts[4]?.bind String.toNat?).getD 0
  validOrganization org && decide (key = counterKey org bucket ∧
    0 < bucket ∧ bucket ≤ hour ∧ hour ≤ bucket + 2 ∧ hour ≤ 99999999)

theorem counterRequiresRecentTenant (key : String) (hour : Nat)
    (ok : recentCounterKey key hour = true) :
    ∃ org bucket, validOrganization org = true ∧ key = counterKey org bucket ∧
      0 < bucket ∧ bucket ≤ hour ∧ hour ≤ bucket + 2 ∧ hour ≤ 99999999 := by
  simp only [recentCounterKey, Bool.and_eq_true, decide_eq_true_eq] at ok
  exact ⟨_, _, ok⟩

/-- HMGET on the known fields returns null for an absent field. A present
    value must be a canonical positive Redis signed 64-bit counter. -/
def validCounterField : Lean.Json → Bool
  | .null => true
  | .str raw =>
    let n := raw.toNat?.getD 0
    decide (raw = toString n ∧ 0 < n ∧ n ≤ 9223372036854775807)
  | _ => false

theorem fieldRequiresCanonicalCount (v : Lean.Json) (ok : validCounterField v = true) :
    v = .null ∨ ∃ n : Nat, v = .str (toString n) ∧ 0 < n ∧ n ≤ 9223372036854775807 := by
  cases v <;> simp [validCounterField] at ok ⊢
  exact ⟨_, ok⟩

structure CounterRow where
  kind : String
  ttl : Nat
  hour : Nat
  size : Nat
  values : List Lean.Json
  deriving Lean.FromJson

def passiveCounter (key : String) (row : CounterRow) : Bool :=
  recentCounterKey key row.hour && row.values.all validCounterField &&
    decide (row.kind = "hash" ∧ 0 < row.ttl ∧ row.ttl ≤ 7200000 ∧
      row.values.length = 7 ∧ 0 < row.size ∧ row.size ≤ 7 ∧
      row.size = (row.values.filter (fun v => !v.isNull)).length)

theorem passiveRequiresCompleteHash (key : String) (row : CounterRow)
    (ok : passiveCounter key row = true) :
    recentCounterKey key row.hour = true ∧
    (∀ v ∈ row.values, v = .null ∨ ∃ n : Nat,
      v = .str (toString n) ∧ 0 < n ∧ n ≤ 9223372036854775807) ∧
    row.kind = "hash" ∧ 0 < row.ttl ∧ row.ttl ≤ 7200000 ∧
    row.values.length = 7 ∧ 0 < row.size ∧ row.size ≤ 7 ∧
    row.size = (row.values.filter (fun v => !v.isNull)).length := by
  simp only [passiveCounter, Bool.and_eq_true, List.all_eq_true, decide_eq_true_eq] at ok
  exact ⟨ok.1.1, fun v hv => fieldRequiresCanonicalCount v (ok.1.2 v hv), ok.2⟩

/-- A positive difference between HLEN and recognized fields might be
    unrelated work. Never classify the whole hash as passive in this case. -/
theorem unknownFieldBlocks (key : String) (row : CounterRow)
    (more : (row.values.filter (fun v => !v.isNull)).length < row.size) :
    passiveCounter key row = false := by
  simp [passiveCounter, Nat.ne_of_gt more]

structure CounterEvidence where
  key : String
  row : CounterRow
  deriving Lean.FromJson

def checkCounter (input : Lean.Json) : Bool :=
  match Lean.fromJson? (α := CounterEvidence) input with
  | .ok e => passiveCounter e.key e.row
  | .error _ => false

def runCases [Lean.FromJson α] [Lean.ToJson β] (f : α → β) : IO Unit := do
  let input ← (← IO.getStdin).readToEnd
  match Lean.Json.parse input >>= (Lean.fromJson? (α := Array α)) with
  | .ok cases => IO.println (Lean.toJson (cases.map f)).compress
  | .error err => throw (IO.userError err)

def main (args : List String) : IO Unit :=
  match args with
  | [] => runCases check
  | ["sweeps"] => runCases idleSweep
  | ["counters"] => runCases checkCounter
  | _ => throw (IO.userError "Expected no arguments, sweeps or counters")
