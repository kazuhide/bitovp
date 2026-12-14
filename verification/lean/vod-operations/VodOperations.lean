import Lean

open Lean

namespace bitovp.VodOperations

structure Job where
  status : String
  submitted : Int
  finished : Option Int
  priority : Json
  vmafPass : Json
  labels : Option (List String)
  deriving FromJson

structure FileQc where
  direction : String
  status : String
  submitted : Int
  finished : Option Int
  verdict : Option String
  parentLabels : Option (List String)
  deriving FromJson

structure UsageDay where
  accountId : String
  usageDay : String
  dayStartMs : Int
  fetchedMs : Int
  kind : String
  buckets : Json
  encodingClasses : Option Json
  deriving FromJson

structure Request where
  schemaVersion : Nat
  organizationActive : Bool
  fromMs : Int
  toMs : Int
  targetSeconds : String
  testJobs : Option String
  jobs : List Job
  checks : List FileQc
  account : String
  billingDays : List String
  usage : List UsageDay
  deriving FromJson

structure Latency where
  priority : Option Nat
  samples : Nat
  p50HundredthsOfMs : Option Nat
  p95HundredthsOfMs : Option Nat
  withinTarget : Option Nat
  deriving ToJson

structure Coverage where
  check : String
  cohort : Nat
  observed : Nat
  passed : Nat
  warnings : Nat
  remediation : Nat
  failed : Nat
  deriving ToJson

def inRange (fromMs toMs time : Int) : Bool :=
  fromMs ≤ time && time < toMs

def finishTime (status : String) (submitted : Int) (finished : Option Int) : Option Int :=
  finished.filter fun endMs => status == "FINISHED" && submitted ≤ endMs

def priorityOf (value : Json) : Option Nat := do
  let .num number := value | none
  let magnitude := number.mantissa.natAbs
  -- A larger scale already makes every nonzero magnitude fractional.
  let divisor := 10 ^ min number.exponent (toString magnitude).length
  let priority := magnitude / divisor
  if number.mantissa ≥ 0 && magnitude % divisor == 0 && priority ≤ 100
  then some priority else none

def withinTarget (targetMs : Nat) (samples : List Nat) : Nat :=
  samples.countP (· ≤ targetMs)

theorem withinTarget_le_samples (targetMs : Nat) (samples : List Nat) :
    withinTarget targetMs samples ≤ samples.length :=
  List.countP_le_length

/-- A percentile uses PostgreSQL's continuous linear interpolation. Integer
arithmetic yields hundredths of a millisecond for integral percentile ranks. -/
def percentile (rankPercent : Nat) (samples : List Nat) : Option Nat := do
  let sorted := samples.mergeSort (· ≤ ·)
  let rank := rankPercent * (sorted.length - 1)
  let lower ← sorted[rank / 100]?
  let upper := sorted[rank / 100 + 1]?.getD lower
  let weight := rank % 100
  return lower * (100 - weight) + upper * weight

theorem percentile_empty (rank : Nat) : percentile rank [] = none := by
  simp [percentile]

def coverage (check : String) (outcomes : List (Option String)) : Coverage :=
  { check, cohort := outcomes.length, observed := outcomes.countP Option.isSome
    passed := outcomes.countP (· == some "PASS")
    warnings := outcomes.countP (· == some "PASS_WITH_WARNINGS")
    remediation := outcomes.countP (· == some "NEEDS_REMEDIATION")
    failed := outcomes.countP (· == some "FAIL") }

theorem observed_le_cohort (check : String) (outcomes : List (Option String)) :
    (coverage check outcomes).observed ≤ (coverage check outcomes).cohort :=
  List.countP_le_length

def vmafVerdict (job : Job) : Option String :=
  job.vmafPass.getBool?.toOption.map fun passed => if passed then "PASS" else "FAIL"

def fileQcVerdict (check : FileQc) : Option String := do
  let _ ← finishTime check.status check.submitted check.finished
  check.verdict.filter fun value =>
    ["PASS", "PASS_WITH_WARNINGS", "NEEDS_REMEDIATION", "FAIL"].contains value

theorem verdict_without_finish (direction status : String) (atMs : Int) (verdict : Option String) :
    fileQcVerdict ⟨direction, status, atMs, none, verdict, none⟩ = none := rfl

def targetMs (text : String) : Option Nat :=
  if ["900", "1800", "3600", "7200", "14400"].contains text
  then text.toNat?.map (· * 1000)
  else none

-- Align decimal scales before addition. No implicit substitution for a
-- missing bucket and no floating-point arithmetic for present evidence.
private def addMinutes (left right : JsonNumber) : JsonNumber :=
  let scale := max left.exponent right.exponent
  ⟨left.mantissa * (10 ^ (scale - left.exponent) : Nat)
   + right.mantissa * (10 ^ (scale - right.exponent) : Nat), scale⟩

private def finiteMinutes (amount : JsonNumber) : Bool :=
  let largest := JsonNumber.fromNat (17976931348623157 * 10 ^ 292)
  let magnitude := { amount with mantissa := (amount.mantissa.natAbs : Int) }
  !(largest < magnitude)

private def bucketMinutes (buckets : Json) (key : String) : Option JsonNumber := do
  let .num value ← (buckets.getObjVal? key).toOption | none
  if finiteMinutes value then some value else none

private def billingBuckets := ["SD", "HD", "UHD", "AUDIO", "UNKNOWN"]

private def encodingClass (entry : Json) : Option (String × JsonNumber) := do
  let _ ← ((entry.getObjVal? "codec").bind Json.getStr?).toOption
  let resolution ← ((entry.getObjVal? "resolution").bind Json.getStr?).toOption
  let amount ← bucketMinutes entry "billableMinutes"
  if billingBuckets.contains resolution && amount.mantissa != 0 then some (resolution, amount) else none

private def classesConfirmZero (value : Option Json) : Bool :=
  (do
    let .arr entries ← value | none
    let observed : List (String × JsonNumber) ← entries.toList.mapM encodingClass
    return !observed.isEmpty && billingBuckets.all fun bucket =>
      let total := observed.foldl (fun (total : JsonNumber) (entry : String × JsonNumber) =>
        if entry.1 == bucket then addMinutes total entry.2 else total) 0
      total.mantissa == 0).getD false

def dailyEncodingMinutes (buckets : Json) (classes : Option Json := none) : Option Json := do
  let components ← billingBuckets.mapM (bucketMinutes buckets)
  -- The writer may fill every bucket with zero when billing fields are absent.
  if !components.any (·.mantissa != 0) && !classesConfirmZero classes then none else
    let total := components.foldl addMinutes 0
    -- Emit an unscaled zero so even a cancellation at high precision is valid JSON.
    if total.mantissa == 0 then some (.num 0)
    else if finiteMinutes total then some (.num total) else none

theorem no_buckets_no_billing : dailyEncodingMinutes Json.null = none := rfl

def billingObservation (account date : String) (usage : List UsageDay) : Option Json := do
  let row ← usage.find? fun row =>
    row.accountId == account && row.usageDay == date && row.kind == "VOD" && row.dayStartMs ≤ row.fetchedMs
  dailyEncodingMinutes row.buckets row.encodingClasses

structure Projection where
  submitted : Nat
  finished : Nat
  success : Nat
  terminal : Nat
  latency : List Latency
  quality : List Coverage
  billableMinutes : List (Option Json)
  deriving ToJson

def matchesTestLabel (selection : Option String) (labels : Option (List String)) : Bool :=
  let marked := (labels.getD []).contains "test"
  match selection.getD "all" with
  | "all" => true
  | "only" => marked
  | "exclude" => !marked
  | _ => false

theorem test_filter_partition (labels : Option (List String)) :
    matchesTestLabel (some "only") labels = !(matchesTestLabel (some "exclude") labels) := by
  simp [matchesTestLabel]

theorem only_test_omits_unlinked : matchesTestLabel (some "only") none = false := rfl

private def activeProjection (req : Request) : Projection := Id.run do
  let jobs := req.jobs.filter fun j => j.status != "DRAFT" && matchesTestLabel req.testJobs j.labels
  let submitted := jobs.filter (inRange req.fromMs req.toMs ∘ Job.submitted)
  let completions := jobs.filterMap fun job => do
    let endMs ← finishTime job.status job.submitted job.finished
    if !inRange req.fromMs req.toMs endMs then none
    else some (priorityOf job.priority, (endMs - job.submitted).toNat)
  let checks := req.checks.filter fun q =>
    inRange req.fromMs req.toMs q.submitted && matchesTestLabel req.testJobs q.parentLabels
  let mut latencies := []
  for priority in (completions.map Prod.fst).eraseDups do
    let durations := (completions.filter (·.fst == priority)).map Prod.snd
    latencies := { priority, samples := durations.length
                   p50HundredthsOfMs := percentile 50 durations
                   p95HundredthsOfMs := percentile 95 durations
                   withinTarget := (targetMs req.targetSeconds).map (withinTarget · durations) } :: latencies
  return {
    submitted := submitted.length
    finished := completions.length
    success := submitted.countP (·.status == "FINISHED")
    terminal := submitted.countP fun job => ["FINISHED", "ERROR", "QC_FAILED"].contains job.status
    latency := latencies
    billableMinutes := req.billingDays.map fun day => billingObservation req.account day req.usage
    quality := [
      coverage "VMAF gate" (submitted.map vmafVerdict),
      coverage "File QC intake" ((checks.filter (·.direction == "INTAKE")).map fileQcVerdict),
      coverage "File QC output" ((checks.filter (·.direction == "OUTPUT")).map fileQcVerdict)
    ]
  }

def project (req : Request) : Option Projection :=
  if req.organizationActive && ["all", "only", "exclude"].contains (req.testJobs.getD "all")
    then some (activeProjection req) else none

theorem inactive_organization_has_no_projection (req : Request) (inactive : req.organizationActive = false) :
    project req = none := by
  simp [project, inactive]

end bitovp.VodOperations
