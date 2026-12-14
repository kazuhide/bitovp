namespace WorkOrder

def regionBlocked (regions allowed : List String) : Bool :=
  !allowed.isEmpty && regions.any (fun region =>
    region == "AUTO" || region == "EXTERNAL" || !allowed.contains region)

def policy (publicRead : Bool) (regions allowed : List String) : List String :=
  (if publicRead then ["PUBLIC_READ"] else []) ++
  (if regionBlocked regions allowed then ["REGION_OUTSIDE_ALLOWLIST"] else [])

theorem publicOutputNeverAdmitted (regions allowed : List String) :
    "PUBLIC_READ" ∈ policy true regions allowed := by
  simp [policy]

theorem unresolvedRegionBlocked (allowed : List String)
    (configured : allowed.isEmpty = false) :
    regionBlocked ["AUTO"] allowed = true := by
  simp [regionBlocked, configured]

def selectsAisa (policy : String) (flagged : Bool) : Bool :=
  policy == "ALL" || (policy == "FLAGGED" && flagged)

structure Asset where
  durationMs : Option Nat
  flagged : Bool

def aisaDuration : List Asset → String → Option Nat
  | [], _ => some 0
  | row :: tail, mode =>
    if selectsAisa mode row.flagged then do
      let duration ← row.durationMs
      let rest ← aisaDuration tail mode
      some (duration + rest)
    else
      aisaDuration tail mode

theorem offHasNoDuration (rows : List Asset) :
    aisaDuration rows "OFF" = some 0 := by
  induction rows with
  | nil => rfl
  | cons row tail ih => simpa [aisaDuration, selectsAisa] using ih

theorem missingDurationPropagates (tail : List Asset) :
    aisaDuration (⟨none, true⟩ :: tail) "FLAGGED" = none := by
  simp [aisaDuration, selectsAisa]

def inputBitratePct (kbps : Nat) : Option Nat :=
  if kbps ≤ 100000 then some 100
  else if kbps ≤ 200000 then some 125
  else if kbps ≤ 500000 then some 175
  else if kbps ≤ 1000000 then some 250
  else if kbps ≤ 2000000 then some 400
  else none

def baseMilliMinutes (ms weight codecPct bitratePct passPct : Nat) : Nat :=
  let tenSecondBlocks := (ms + 9999) / 10000
  let scaled := tenSecondBlocks * weight * codecPct * bitratePct * passPct
  (scaled + 5999999) / 6000000

theorem multipleOfMinuteStandard (minutes : Nat) :
    baseMilliMinutes (60000 * minutes) 1000 100 100 100 = 1000 * minutes := by
  have blocks : (60000 * minutes + 9999) / 10000 = 6 * minutes := by omega
  simp only [baseMilliMinutes, blocks]
  omega

def canCoalesce (equalProcessing sameStorageKind distinctBucket : Bool) : Bool :=
  equalProcessing && sameStorageKind && distinctBucket

theorem identicalBucketNeverCoalesces (processing storage : Bool) :
    canCoalesce processing storage false = false := by
  simp [canCoalesce]

/-- An ACL-aware target must always carry PRIVATE. An external transport
    cannot satisfy a deployment that requires explicit object ACLs. -/
def accessAllowed (capable boundPrivate strict : Bool) : Bool :=
  if capable then boundPrivate else !strict

theorem noImplicitAcl (strict : Bool) :
    accessAllowed true false strict = false := by cases strict <;> rfl

theorem strictRequiresPrivate (capable boundPrivate : Bool)
    (h : accessAllowed capable boundPrivate true = true) :
    capable = true ∧ boundPrivate = true := by
  cases capable <;> cases boundPrivate <;> simp_all [accessAllowed]

theorem allDestinationsPrivate (outputs : List (Bool × Bool))
    (h : outputs.all (fun p => accessAllowed p.1 p.2 true) = true)
    (p : Bool × Bool) (mem : p ∈ outputs) : p.1 = true ∧ p.2 = true :=
  strictRequiresPrivate _ _ (List.all_eq_true.mp h p mem)

end WorkOrder
