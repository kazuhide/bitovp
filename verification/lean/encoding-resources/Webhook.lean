import Lean.Data.Json

/-!
Signed webhook observations for one encoding. The receiver checks ownership and
authenticity before admitting a delivery. Keys model nonempty identifiers and
raw payloads before hashing.
Progress values represent ordered non-negative measurements in one common unit.
The production code parses timestamps and validates the raw payload.
-/

namespace bitovp.Webhook

open Lean Std
set_option autoImplicit false

inductive Mode where
  | PER_ENCODING | POLL_ONLY | PENDING_VERSION
  deriving DecidableEq, ToJson

/-- A selected, canonical release is required for Push, even for a fixed request. -/
def mode (oldRequest missing : Bool) : Option (Nat × Nat) → Mode
  | some (major, minor) =>
    if major = 2 ∧ minor ≥ 285 ∨ major = 3 then .PER_ENCODING
    else if major = 2 then .POLL_ONLY else .PENDING_VERSION
  | none => if oldRequest && missing then .POLL_ONLY else .PENDING_VERSION

theorem pushExactlyForSupportedReleases (old missing : Bool) (release : Option (Nat × Nat)) :
    mode old missing release = .PER_ENCODING ↔
    ∃ major minor, release = some (major, minor) ∧
      ((major = 2 ∧ minor ≥ 285) ∨ major = 3) := by
  rcases release with _ | ⟨major, minor⟩
  · cases old <;> cases missing <;> simp [mode]
  · simp [mode, and_assoc]
    split <;> simp_all

def release (version : Option String) : Option (Nat × Nat) := do
  let [major, minor, patch] := (← version).splitOn "." | none
  let parse (part : String) : Option Nat := do
    let n ← part.toNat?
    guard (toString n == part && n ≤ 9007199254740991)
    return n
  let _ ← parse patch
  return (← parse major, ← parse minor)

def heartbeat (requested selected : Option String) : Mode :=
  let old := mode false false (release requested) == .POLL_ONLY
  mode old (selected.getD "").isEmpty (release selected)

theorem heartbeatRequiresResolution (requested selected : Option String) :
    heartbeat requested selected = .PER_ENCODING ↔
    ∃ major minor, release selected = some (major, minor) ∧
      ((major = 2 ∧ minor ≥ 285) ∨ major = 3) := by
  exact pushExactlyForSupportedReleases _ _ _

inductive Source where
  | event (id : String)
  | delivery (id : String)
  | body (raw : String)
  deriving DecidableEq

structure Delivery where
  scope : String
  eventId : Option String
  id : Option String
  payload : String
  deriving ToJson

/-- The reused notification ID is never an event identifier. -/
def key (d : Delivery) : String × Source :=
  (d.scope, match d.eventId, d.id with
    | some id, _ => .event id
    | none, some id => .delivery id
    | none, none => .body d.payload)

theorem scopeIsolation (a b : Delivery) (h : a.scope ≠ b.scope) : key a ≠ key b :=
  fun eq => h (congrArg Prod.fst eq)

theorem eventIdentity (a b : Delivery) (x y : String)
    (ha : a.eventId = some x) (hb : b.eventId = some y) :
    key a = key b ↔ a.scope = b.scope ∧ x = y := by
  simp [key, ha, hb]

theorem deliveryIdentity (a b : Delivery) (x y : String)
    (ha : a.eventId = none) (hb : b.eventId = none)
    (hx : a.id = some x) (hy : b.id = some y) :
    key a = key b ↔ a.scope = b.scope ∧ x = y := by
  simp [key, ha, hb, hx, hy]

theorem payloadIdentity (a b : Delivery)
    (ha : a.eventId = none) (hb : b.eventId = none)
    (hx : a.id = none) (hy : b.id = none) :
    key a = key b ↔ a.scope = b.scope ∧ a.payload = b.payload := by
  simp [key, ha, hb, hx, hy]

def admit (seen : List (String × Source)) (d : Delivery) :=
  if key d ∈ seen then seen else key d :: seen

theorem retryIsIdempotent (seen : List (String × Source)) (a b : Delivery)
    (sameKey : key a = key b) : admit (admit seen a) b = admit seen a := by
  unfold admit
  rw [sameKey]
  split <;> simp_all

/-- Newest timestamp, terminal status, known progress, error and ascending stage name. -/
abbrev Rank := Nat × Bool × Option Nat × Bool × String
local instance : Ord Rank :=
  .lex inferInstance (.lex inferInstance (.lex inferInstance (.lex inferInstance (.opposite inferInstance))))

def choose (a b : Rank) : Rank := if compare a b = .lt then b else a

theorem newerWins (a b : Rank) (later : a.1 < b.1) : choose a b = b := by
  unfold choose
  apply ite_eq_left
  change (compare a.1 b.1).then _ = .lt
  rw [Nat.compare_eq_lt.mpr later]
  rfl

theorem idempotent (a : Rank) : choose a a = a := by simp [choose]

theorem commutative (a b : Rank) : choose a b = choose b a := by
  unfold choose
  rw [OrientedOrd.eq_swap (a := b) (b := a)]
  cases h : compare a b with
  | eq => exact compare_eq_iff_eq.mp h
  | _ => rfl

theorem associative (a b c : Rank) : choose (choose a b) c = choose a (choose b c) := by
  by_cases ab : compare a b = .lt
  · by_cases bc : compare b c = .lt
    · simp [choose, ab, bc, TransCmp.lt_trans ab bc]
    · simp [choose, ab, bc]
  · by_cases bc : compare b c = .lt
    · simp [choose, ab, bc]
    · have ac := Ordering.isGE_iff_ne_lt.mp (TransOrd.isGE_trans
        (Ordering.ne_lt_iff_isGE.mp ab) (Ordering.ne_lt_iff_isGE.mp bc))
      simp [choose, ab, bc, ac]

theorem reorder (start : Rank) {xs ys : List Rank} (h : xs.Perm ys) :
    xs.foldl choose start = ys.foldl choose start := by
  induction h generalizing start with
  | nil => rfl
  | cons x _ ih => exact ih (choose start x)
  | swap x y tail =>
    simp only [List.foldl_cons, associative, commutative y x]
  | trans _ _ ih jh => exact (ih start).trans (jh start)

/-- A terminal notification requests a status read. Only the read can confirm completion. -/
structure Signal where
  api : Bool
  status : String
  deriving ToJson

def terminal (word : String) : Bool :=
  ["FINISHED", "ERROR", "CANCELED", "TRANSFER_ERROR"].contains word

def confirmed (signals : List Signal) : Bool :=
  signals.any fun s => s.api && terminal s.status

theorem confirmedOnlyByRead (signals : List Signal) :
    confirmed signals ↔ ∃ s ∈ signals, s.api = true ∧ terminal s.status = true := by
  simp [confirmed]

theorem webhookCannotTerminate (s : String) (rest : List Signal) :
    confirmed (⟨false, s⟩ :: rest) = confirmed rest := rfl

def versions : List (Option String) :=
  [none, "", "BETA", "1.285.0", "2.284.9", "2.285.0", "2.296.0", "3.0.0", "3.1.2",
    "3.0.0-rc.1", "3.00.0", "3.0.9007199254740992", "4.0.0", "3.0.0+build.1"]

def deliveries : List Delivery :=
  let ids := [none, some "first", some "second"]
  ["receiver-a", "receiver-b"].flatMap fun scope =>
    ids.flatMap fun event => ids.flatMap fun id =>
      ["one", "two"].map fun body => ⟨scope, event, id, body⟩

inductive StageStatus where
  | RUNNING | FINISHED | ERROR
  deriving DecidableEq, ToJson

structure Stage where
  observedNs : Nat
  status : StageStatus
  progress : Option Nat
  name : String
  deriving ToJson

def Stage.rank (s : Stage) : Rank :=
  (s.observedNs, s.status != .RUNNING, s.progress, s.status == .ERROR, s.name)

def unrank : Rank → Stage
  | (ns, done, progress, error, name) =>
    ⟨ns, if error then .ERROR else if done then .FINISHED else .RUNNING, progress, name⟩

theorem rankPreservesStage (s : Stage) : unrank s.rank = s := by
  rcases s with ⟨_, status, _, _⟩
  cases status <;> rfl

/-- A running 100% sample and an explicit completion can arrive in either order.
    Keep one maximum for running 100% and one for all other samples of this type. -/
abbrev Evidence := Option Rank × Option Rank

def keep : Option Rank → Rank → Option Rank
  | none, b => some b
  | some a, b => some (choose a b)

theorem keepSwap (start : Option Rank) (a b : Rank) :
    keep (keep start a) b = keep (keep start b) a := by
  cases start <;> simp only [keep, associative, commutative a b]

def hundred (s : Stage) : Bool := s.status == .RUNNING && s.progress == some 100

def recordStage (e : Evidence) (s : Stage) : Evidence :=
  if hundred s then (e.1, keep e.2 s.rank) else (keep e.1 s.rank, e.2)

theorem evidencePerm (start : Evidence) {xs ys : List Stage} (h : xs.Perm ys) :
    xs.foldl recordStage start = ys.foldl recordStage start := by
  induction h generalizing start with
  | nil => rfl
  | cons x _ ih => exact ih (recordStage start x)
  | swap x y tail =>
    simp only [List.foldl_cons]
    cases hx : hundred x <;> cases hy : hundred y <;>
      simp only [recordStage, hx, hy, Bool.false_eq_true, ↓reduceIte, keepSwap _ y.rank x.rank]
  | trans _ _ ih jh => exact (ih start).trans (jh start)

/-- The first element is visible. The other maximum survives for a late restart. -/
def present : Evidence → Evidence
  | (none, full) => (full, none)
  | (some other, none) => (some other, none)
  | (some other, some full) =>
    if other.2.1 then (some other, some full)
    else if compare other full = .lt then (some full, some other)
    else (some other, some full)

/-- Reloading the winner and alternate reconstructs both groups, whichever was visible. -/
theorem reloadBoth (other full : Stage)
    (ordinary : hundred other = false) (atLimit : hundred full = true) :
    let saved := present (some other.rank, some full.rank)
    ((saved.1.toList ++ saved.2.toList).map unrank).foldl recordStage (none, none) =
      (some other.rank, some full.rank) := by
  simp only [present]
  split
  · simp [rankPreservesStage, recordStage, ordinary, atLimit, keep]
  · split <;> simp [rankPreservesStage, recordStage, ordinary, atLimit, keep]

theorem completionProtected (done full : Stage) (previous : Option Rank)
    (explicit : done.status = .FINISHED ∨ done.status = .ERROR) (atLimit : hundred full) :
    present (recordStage (some done.rank, previous) full) =
      (some done.rank, keep previous full.rank) := by
  cases previous <;> rcases explicit with h | h <;>
    simp [recordStage, atLimit, present, keep, Stage.rank, h]

theorem restartRestoresChronology (prior restart full : Stage)
    (later : prior.observedNs < restart.observedNs)
    (running : restart.status = .RUNNING) (below : restart.progress ≠ some 100) :
    (present (recordStage (some prior.rank, some full.rank) restart)).1 =
      some (choose restart.rank full.rank) := by
  have partialSample : hundred restart = false := by simp [hundred, below]
  have active : restart.rank.2.1 = false := by simp [Stage.rank, running]
  simp only [recordStage, partialSample, Bool.false_eq_true, ↓reduceIte,
    keep, newerWins prior.rank restart.rank later, present, active]
  unfold choose
  split <;> rfl

def projection (xs : List Stage) (name : String) : Evidence :=
  present ((xs.filter (·.name == name)).foldl recordStage (none, none))

theorem projectionPerm {xs ys : List Stage} (h : xs.Perm ys) :
    projection xs = projection ys := by
  funext name
  exact congrArg present (evidencePerm _ (h.filter (·.name == name)))

def names := ["Encoding", "Per-Title analysis", "Analysis"]

def stages : List Stage :=
  [0, 1, 1000000].flatMap fun ns =>
    [StageStatus.RUNNING, .FINISHED, .ERROR].flatMap fun status =>
      [none, some 0, some 42, some 100].flatMap fun progress =>
        names.map fun name => ⟨ns, status, progress, name⟩

structure Trace where
  input : List Stage
  stages : List Stage
  stageAlternates : List Stage
  deriving ToJson

def trace (input : List Stage) : Trace :=
  let results := names.map (projection input)
  let sorted (select : Evidence → Option Rank) :=
    ((results.filterMap select).mergeSort (fun a b => compare a b != .lt)).map unrank
  ⟨input, sorted Prod.fst, sorted Prod.snd⟩

/-- Tied observations, late completions and starts either side of a completion. -/
def traces : List Trace :=
  let byType := names.flatMap fun name =>
    [StageStatus.FINISHED, .ERROR].flatMap fun status =>
      [none, some 100].flatMap fun completed =>
        [0, 1, 2, 3].flatMap fun fullNs =>
          let done : Stage := ⟨1, status, completed, name⟩
          let full : Stage := ⟨fullNs, .RUNNING, some 100, name⟩
          trace [done, full] :: [0, 1, 2].flatMap fun restartNs =>
            [none, some 0, some 42].map fun progress =>
              trace [done, full, ⟨restartNs, .RUNNING, progress, name⟩]
  byType ++ [
    trace [⟨3, .FINISHED, some 100, "Encoding"⟩, ⟨4, .RUNNING, some 100, "Encoding"⟩,
      ⟨2, .ERROR, none, "Analysis"⟩, ⟨5, .RUNNING, some 100, "Analysis"⟩,
      ⟨1, .RUNNING, none, "Per-Title analysis"⟩, ⟨6, .RUNNING, some 100, "Per-Title analysis"⟩],
    trace [⟨1, .FINISHED, none, "Analysis"⟩, ⟨2, .RUNNING, some 100, "Analysis"⟩,
      ⟨3, .RUNNING, none, "Analysis"⟩, ⟨4, .RUNNING, some 100, "Analysis"⟩]]

def signals : List Signal :=
  [false, true].flatMap fun api =>
    ["CREATED", "QUEUED", "RUNNING", "FINISHED", "ERROR", "CANCELED", "TRANSFER_ERROR", "UNKNOWN"].map
      fun word => ⟨api, word⟩

/-- Only a recent provider observation and three terminal subscriptions
    with the same key and receiver base allow a longer status read interval. -/
def covered (age : Int) (key : String) (keys : List String) : Bool :=
  decide (0 ≤ age ∧ age ≤ 60000 ∧ key ≠ "" ∧ keys.length = 3) &&
    keys.all fun k => k == key

theorem coverageRequiresSameRoute (age : Int) (key : String) (keys : List String) :
    covered age key keys = true ↔
    (0 ≤ age ∧ age ≤ 60000 ∧ key ≠ "" ∧ keys.length = 3) ∧
    ∀ k ∈ keys, k = key := by
  simp [covered]

structure Coverage where
  age : Int
  key : String
  keys : List String
  accepted : Bool
  deriving ToJson

def coverage : List Coverage :=
  let values := ["", "a@current", "b@current", "a@retired"]
  [-1, 0, 59999, 60000, 60001].flatMap fun age =>
    values.flatMap fun key => values.flatMap fun a =>
      values.flatMap fun b => values.map fun c =>
        ⟨age, key, [a,b,c], covered age key [a,b,c]⟩

/-- For one signed owner, kind and token, classify the resource and subscription
    independently. Missing, invalid and conflicting identifiers are malformed. -/
inductive ReceiptIdentity where
  | same | other | malformed
  deriving DecidableEq

inductive ReceiptDisposition where
  | count | ignore | unknown
  deriving DecidableEq, ToJson

def receiptDecision (state : Option Json) (resource hook : ReceiptIdentity) : ReceiptDisposition :=
  if resource = .malformed ∨ hook = .malformed then .unknown else
  match state with
  | some (.str "RESOLVED") => .ignore
  | none | some (.str "FIRED") =>
    if resource = .same ∧ hook = .same then .count else .ignore
  | _ => .unknown

theorem onlyMatchingFireCounts (state : Option Json) (resource hook : ReceiptIdentity)
    (h : receiptDecision state resource hook = .count) :
    (state = none ∨ state = some (.str "FIRED")) ∧ resource = .same ∧ hook = .same := by
  unfold receiptDecision at h
  split at h
  · contradiction
  split at h <;> first | contradiction | split at h <;> simp_all

theorem malformedReceiptUnknown (state : Option Json) (resource hook : ReceiptIdentity)
    (h : resource = .malformed ∨ hook = .malformed) :
    receiptDecision state resource hook = .unknown := by simp [receiptDecision, h]

theorem resolutionPreservesCount (resource hook : ReceiptIdentity) (rest : List ReceiptDisposition) :
    (receiptDecision (some (.str "RESOLVED")) resource hook :: rest).count .count =
      rest.count .count := by
  cases resource <;> cases hook <;> simp [receiptDecision]

def receiptCases : List Json :=
  let live := "LIVE_INPUT_STREAM_CHANGED"
  let states : List (Option Json) := [none, some (.str "FIRED"), some (.str "RESOLVED"),
    some (.str "OTHER"), some .null]
  let resources : List (ReceiptIdentity × String × List (String × Json)) := [
    (.same, live, [("encodingId", .str "r")]),
    (.same, "MANIFEST_FINISHED", [("manifest", Json.mkObj [("id", .str "r")])]),
    (.other, live, [("resourceId", .str "other")]),
    (.malformed, live, []),
    (.malformed, live, [("resourceId", .str " ")]),
    (.malformed, live, [("encodingId", .str "r"), ("triggeredForResourceId", .str "other")])]
  let hooks : List (ReceiptIdentity × Option String × List (String × Json)) := [
    (.same, "h", [("webhookId", .str "h"), ("notificationId", .str "h")]),
    (.same, "h", [("webhookId", .str "h")]),
    (.same, "h", [("notificationId", .str "h")]),
    (.other, "h", [("webhookId", .str "other")]),
    (.malformed, "h", []),
    (.malformed, "h", [("webhookId", .str "")]),
    (.malformed, "h", [("webhookId", .str " ")]),
    (.malformed, " ", [("webhookId", .str "h")]),
    (.malformed, "h", [("webhookId", .str "h"), ("notificationId", .str "other")]),
    (.malformed, none, [("webhookId", .str "h")])]
  states.flatMap fun state => resources.flatMap fun (resource, event, ids) =>
    hooks.map fun (hook, expected, subscription) =>
      let body := Json.mkObj (state.toList.map (fun s => ("state", s)) ++ ids ++ subscription)
      Json.arr #[body, toJson event, toJson expected, toJson (receiptDecision state resource hook)]

/-- Missing evidence (including a truncated receiver window) is distinct
from measuring zero requests. FIRED is a provider state, not an HTTP receipt. -/
def gap (complete : Bool) (fired muted received : Option Nat) : Option Int := do
  if !complete then none else
    let f ← fired
    let m ← muted
    let r ← received
    if m > f then none else some ((f : Int) - m - r)

theorem unknownWhenIncomplete (f m r : Option Nat) : gap false f m r = none := by
  simp [gap]

theorem exactWhenComparable (f m r : Nat) (h : m ≤ f) :
    gap true f m r = some ((f : Int) - m - r) := by
  simp [gap, Nat.not_lt.mpr h]

/-- In the simple one-shot case, count the dispatches, then the receipts.
Identical state and receipt counts are compatible with two different
numbers of HTTP sends, even without retries or muting. -/
def sends (fired filtered : Nat) : Nat := fired - filtered
def receipts (fired filtered lost : Nat) : Nat := sends fired filtered - lost

theorem countsCannotIdentifyAttempts (fired extra : Nat)
    (positive : 0 < extra) (valid : extra ≤ fired) :
    receipts fired extra 0 = receipts fired 0 extra ∧
    sends fired extra < sends fired 0 := by
  unfold receipts sends
  omega

def comparison (direct complete : Bool) (f m r : Option Nat) : Option Int :=
  if direct then none else gap complete f m r

theorem directHasNoStateGap (complete : Bool) (f m r : Option Nat) :
    comparison true complete f m r = none := rfl

/-- A validated pair is useful only when the sender and receiver both
report sustained progress. Durations are integer milliseconds. -/
def cadence (base observed received sentGap arrivalGap : Int) : Int :=
  if 0 < base ∧ 0 ≤ observed ∧ 0 ≤ received ∧
      1000 ≤ sentGap ∧ 1000 ≤ arrivalGap ∧ max sentGap arrivalGap ≤ 15000 then
    let window := if max sentGap arrivalGap ≤ 5000 then 30000 else 20000
    max base (window - max observed received)
  else base

theorem cadenceBounds (b o r s a : Int) :
    b ≤ cadence b o r s a ∧ cadence b o r s a ≤ max b 30000 := by
  unfold cadence
  split
  · dsimp
    split <;> omega
  · omega

theorem noExtensionForBurstOrSilence (b o r s a : Int)
    (h : s < 1000 ∨ a < 1000 ∨ 15000 < s ∨ 15000 < a ∨
      30000 ≤ max o r ∨ o < 0 ∨ r < 0) :
    cadence b o r s a = b := by
  unfold cadence
  split
  · dsimp
    split <;> omega
  · rfl

theorem extensionExpires (b o r s a : Int) (h : b < cadence b o r s a) :
    cadence b o r s a + max o r ≤ 30000 := by
  unfold cadence at *
  split at * <;> simp_all
  split at * <;> omega

def cadenceCases : List Json :=
  let gaps : List Int := [-1, 0, 999, 1000, 5000, 5001, 15000, 15001]
  let ages : List (Int × Int) := [(-1,0),(0,-1),(0,0),(10,1000),(10001,9999),
    (0,19999),(20000,10),(60001,0)]
  ([0, 1000, 10000, 35000] : List Int).flatMap fun b =>
    ages.flatMap fun (o,r) => gaps.flatMap fun s => gaps.map fun a =>
      Json.arr #[toJson b,toJson o,toJson r,toJson s,toJson a,toJson (cadence b o r s a)]

def apiFirst (complete : Bool) (finish received : Option Nat) : Option Bool :=
  if complete then finish.map fun t =>
    match received with
    | none => true
    | some r => decide (r > t)
  else none

theorem noPollInferenceWithoutRead (b : Bool) (r : Option Nat) :
    apiFirst b none r = none := by simp [apiFirst]

theorem receiptByFinish (f r : Nat) (h : r ≤ f) :
    apiFirst true f r = some false := by simp [apiFirst, Nat.not_lt.mpr h]

/-- The row creation time can predate the current subscription. A history
purge leaves the registration intact, but invalidates prior comparisons. -/
def coversCompletion (created purged : Nat) (registered finish : Option Nat)
    (through : Nat) : Bool :=
  match registered, finish with
  | some start, some t => decide (purged < created ∧ created ≤ t ∧ start ≤ t ∧ t ≤ through)
  | _, _ => false

theorem afterResetUnknown (c p t : Nat) (r f : Option Nat) (h : c ≤ p) :
    coversCompletion c p r f t = false := by
  cases r <;> cases f <;> simp [coversCompletion, Nat.not_lt.mpr h]

theorem replacementUnknown (c p r f t : Nat) (h : f < r) :
    coversCompletion c p r f t = false := by
  simp [coversCompletion, Nat.not_le.mpr h]

/-- Absence of a DELETE marker is informative only for a current
subscription that was tracked since before the initial POST. -/
def coversRemoval (tracked retired : Bool) (finish attempt : Option Nat) : Bool :=
  tracked && match finish, attempt with
  | some f, some t => decide (f < t)
  | some _, none => !retired
  | none, _ => false

theorem untrackedRemoval (retired : Bool) (finish attempt : Option Nat) :
    coversRemoval false retired finish attempt = false := by simp [coversRemoval]

theorem noCompletionAfterAttempt (tracked retired : Bool) (f t : Nat) (h : t ≤ f) :
    coversRemoval tracked retired f t = false := by
  simp [coversRemoval, Nat.not_lt.mpr h]

theorem unboundedRetirement (tracked : Bool) (finish : Option Nat) :
    coversRemoval tracked true finish none = false := by
  cases finish <;> simp [coversRemoval]

/-- A recovered start does not identify the original dispatch time. A
removal attempt must be strictly later than the observation window. -/
def liveWindow (dispatched retired : Bool) (start confirmed through bound : Nat)
    (removal : Option Nat) : Bool :=
  dispatched && decide (start ≤ confirmed ∧ confirmed ≤ through ∧ through ≤ bound) &&
    coversRemoval true retired (some through) removal

theorem recoveredStartIsPartial (retired : Bool) (s c t u : Nat) (r : Option Nat) :
    liveWindow false retired s c t u r = false := by simp [liveWindow]

theorem removalWithinWindowIsPartial (d retired : Bool) (s c t u r : Nat) (h : r ≤ t) :
    liveWindow d retired s c t u (some r) = false := by
  simp [liveWindow, noCompletionAfterAttempt true retired t r h]

theorem missingStartIntervalIsPartial (d retired : Bool) (s c t u : Nat) (r : Option Nat)
    (h : c < s ∨ t < c ∨ u < t) : liveWindow d retired s c t u r = false := by
  have impossible : ¬ (s ≤ c ∧ c ≤ t ∧ t ≤ u) := by omega
  simp [liveWindow, impossible]

def liveWindowCases : List Json :=
  let times : List Nat := [0,1,2,3]
  let removals : List (Option Nat) := [none, some 1, some 3]
  [false,true].flatMap fun d => [false,true].flatMap fun retired =>
    times.flatMap fun s => times.flatMap fun c => times.flatMap fun t => times.flatMap fun u =>
      removals.map fun r => Json.arr #[toJson d, toJson retired, toJson s, toJson c,
        toJson t, toJson u, toJson r, toJson (liveWindow d retired s c t u r)]

def removalCases : List Json :=
  let bs := [false,true]
  let opts : List (Option Nat) := [none, some 0, some 1, some 2, some 3]
  bs.flatMap fun tracked => bs.flatMap fun retired => opts.flatMap fun f =>
    opts.map fun t => Json.arr #[toJson tracked, toJson retired, toJson f, toJson t,
      toJson (coversRemoval tracked retired f t)]

def subscriptionCases : List Json :=
  let ns := [0,1,2,3]
  let opts := none :: ns.map some
  ns.flatMap fun c => ns.flatMap fun p => opts.flatMap fun r => opts.flatMap fun f =>
    ns.map fun t => Json.arr #[toJson c, toJson p, toJson r, toJson f, toJson t,
      toJson (coversCompletion c p r f t)]

def deliveryCases : List Json :=
  let ns : List (Option Nat) := [none, some 0, some 1, some 2, some 15, some 17]
  [false,true].flatMap fun b => ns.flatMap fun f => ns.flatMap fun m => ns.map fun r =>
    Json.arr #[toJson b, toJson f, toJson m, toJson r, toJson (comparison false b f m r), toJson (apiFirst b f r), toJson (comparison true b f m r)]

/-- A probe checks the row immediately after an apparently full page.
    Probing a zero total uses offset one to avoid repeating the first read. -/
def probeDecision (first total rows : Nat) : String :=
  if total = first ∧ rows = 0 then "complete"
  else if first < total ∧ max 1 first + rows ≤ total then "grew"
  else "conflict"

theorem onlyMatchingEmptyProbe (first total rows : Nat) :
    probeDecision first total rows = "complete" ↔ total = first ∧ rows = 0 := by
  unfold probeDecision
  split
  · rename_i h
    exact iff_of_true rfl h
  · rename_i h
    apply iff_of_false _ h
    split <;> decide

theorem growthLeavesCountOpen (first total rows : Nat) (h : first < total) :
    probeDecision first total rows ≠ "complete" := by
  rw [Ne, onlyMatchingEmptyProbe]
  omega

def probeCases : List Json :=
  let counts := [0, 1, 2, 15, 17, 99, 100, 101, 200]
  counts.flatMap fun first => counts.flatMap fun total =>
    [0, 1, 2, 100].map fun rows =>
      Json.arr #[toJson first, toJson total, toJson rows, toJson (probeDecision first total rows)]

/-- Match String.trim in the receiver and consumer, including non-ASCII padding. -/
private def trimSpace (c : Char) : Bool :=
  let n := c.toNat
  decide (9 ≤ n ∧ n ≤ 13 ∨ 0x2000 ≤ n ∧ n ≤ 0x200A) ||
    [32, 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF].contains n

def eventName (s : String) : String :=
  ((s.dropWhile trimSpace).dropEndWhile trimSpace).copy

def refresh (signed : Bool) (event : Option String) (rows : Int) : Bool :=
  signed && rows == 1 && event.any fun e =>
    eventName e != "" && eventName e != "LIVE_ENCODING_HEARTBEAT"

theorem refreshExactly (signed : Bool) (event : Option String) (rows : Int) :
    refresh signed event rows = true ↔ signed = true ∧ rows = 1 ∧
      ∃ e, event = some e ∧ eventName e ≠ "" ∧ eventName e ≠ "LIVE_ENCODING_HEARTBEAT" := by
  cases event <;> simp [refresh, and_assoc]

/-- A lost race to acknowledge an event or a bulk write must not trigger a refresh. -/
theorem noRefreshOnOtherWrites (signed : Bool) (event : Option String) (rows : Int)
    (other : rows ≠ 1) : refresh signed event rows = false := by
  simp [refresh, other]

def refreshCases : List Json :=
  let beat := "LIVE_ENCODING_HEARTBEAT"
  let pad := String.ofList ([0x3000, 0xFEFF, 0xA0, 0x2028].map Char.ofNat)
  let events : List (Option String) := [none, "", " \t\n", pad, beat, pad ++ beat ++ " ",
    "ENCODING_STATUS_CHANGED", "LIVE_INPUT_STREAM_CHANGED", " ENCODING_ERROR ", beat ++ "_OTHER"]
  [false, true].flatMap fun signed => events.flatMap fun event =>
    ([-1, 0, 1, 2] : List Int).map fun rows =>
      Json.arr #[toJson signed, toJson event, toJson rows, toJson (refresh signed event rows)]

def vectors : Json := Json.mkObj [
  ("refreshCases", toJson refreshCases),
  ("probeCases", toJson probeCases),
  ("liveWindowCases", toJson liveWindowCases),
  ("removalCases", toJson removalCases),
  ("subscriptionCases", toJson subscriptionCases),
  ("receiptCases", toJson receiptCases),
  ("deliveryCases", toJson deliveryCases),
  ("cadenceCases", toJson cadenceCases),
  ("coverage", toJson coverage),
  ("versions", toJson versions),
  ("modes", toJson (versions.map fun a => versions.map (heartbeat a))),
  ("deliveries", toJson deliveries),
  ("same", toJson (deliveries.map fun a => deliveries.map fun b => decide (key a = key b))),
  ("stages", toJson stages),
  ("traces", toJson traces),
  ("prefer", toJson (stages.map fun a => stages.map fun b => decide (choose a.rank b.rank = a.rank))),
  ("signals", toJson signals),
  ("confirmed", toJson (signals.map fun s => confirmed [s]))]

end bitovp.Webhook

def main : IO Unit := IO.println bitovp.Webhook.vectors.compress
