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

def main : IO Unit := do
  let input ← (← IO.getStdin).readToEnd
  match Lean.Json.parse input >>= (Lean.fromJson? (α := Array Evidence)) with
  | .ok cases => IO.println (Lean.toJson (cases.map check)).compress
  | .error err => throw (IO.userError err)
