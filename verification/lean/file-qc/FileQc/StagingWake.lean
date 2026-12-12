import Lean.Data.Json

open Lean

namespace bitovp.FileQc

structure StagingWakeInput where
  status : String
  fileQcPublicationPhase : Option String
  cancelRequested : Bool
  qcOverridden : Bool
  allowUnstarted : Bool
  doneSteps : Int
  bitmovinAccountId : Option String
  bitmovinEncodingId : Option String
  stepLog : List Json
  deriving FromJson, ToJson

inductive StagingWakeDecision where
  | HOLD
  | RESUME_UNSTARTED
  | POLL_RETAINED (encodingId : String)
  deriving Repr, DecidableEq, FromJson, ToJson

private def field (entry : Json) (key : String) : Option Json :=
  (entry.getObjVal? key).toOption

private def text (entry : Json) (key : String) : Option String :=
  (field entry key).bind (·.getStr?.toOption)

private def hasStatus (entry : Json) (status : String) : Bool :=
  text entry "status" == some status

private def isCreate (entry : Json) : Bool :=
  (text entry "kind").any (·.startsWith "CREATE_")

private def pristine (entry : Json) : Bool :=
  hasStatus entry "PENDING" && match entry with
  | .obj fields => fields.all fun key _ => ["step", "kind", "payload", "refs", "status"].contains key
  | _ => false

private def doneCreate (accountId : Option String) (entry : Json) : Bool :=
  hasStatus entry "DONE" && isCreate entry &&
    (text entry "resourceId").any (·.toList.any (· != ' ')) &&
    !(["error", "adoptExistingOnly", "childCreateDispatch", "roleDeliveryBlocked",
      "roleStorageCreate"].any (fun key => (field entry key).isSome)) &&
    match field entry "resourceAccount" with
    | none => true
    | some account => (text account "id").any (fun id => accountId == some id)

private def encodingRef (entry : Json) : Option String :=
  (field entry "refs").bind (fun refs => text refs "encodingId")

private def matchesRetainedEncoding (start await : Json) (encodingId : Option String)
    (entry : Json) : Bool :=
  text entry "kind" == some "CREATE_ENCODING" &&
    (text entry "step").any (fun step =>
      encodingRef start == some step && encodingRef await == some step) &&
    text entry "resourceId" == encodingId

private def confirmedStarted (start : Json) : Bool :=
  hasStatus start "DONE" &&
    (field start "response").bind (fun response => field response "started") == some (.bool true)

private def mayResumeUnstarted (input : StagingWakeInput) (prep : List Json)
    (start await : Json) : Bool :=
  input.allowUnstarted && decide (0 ≤ input.doneSteps ∧ input.doneSteps ≤ (prep.length : Int)) &&
    (prep.take input.doneSteps.toNat).all (doneCreate input.bitmovinAccountId) &&
    (prep.drop input.doneSteps.toNat).all (fun entry => isCreate entry && pristine entry) &&
    pristine start && pristine await

private def mayPollRetained (input : StagingWakeInput) (prep : List Json)
    (start await : Json) : Bool :=
  input.doneSteps == (prep.length : Int) + 1 &&
    prep.all (doneCreate input.bitmovinAccountId) && confirmedStarted start &&
    (hasStatus await "PENDING" || hasStatus await "RUNNING")

/-- Journal eligibility within the staging recovery selector. The transaction,
lease, age, batch limit, and later plan and provider checks have their own boundaries. -/
def stagingWakeDecision (input : StagingWakeInput) : StagingWakeDecision :=
  if input.status == "RUNNING" && input.fileQcPublicationPhase == some "ADMITTED" &&
      !input.cancelRequested && !input.qcOverridden then
    match input.stepLog.reverse with
    | await :: start :: rest =>
      let prep := rest.reverse
      if text start "kind" == some "START_ENCODING" && text await "kind" == some "AWAIT_ENCODING" &&
          prep.any (matchesRetainedEncoding start await input.bitmovinEncodingId) then
        if mayResumeUnstarted input prep start await then .RESUME_UNSTARTED
        else if mayPollRetained input prep start await then
          match input.bitmovinEncodingId with
          | some id => .POLL_RETAINED id
          | none => .HOLD
        else .HOLD
      else .HOLD
    | _ => .HOLD
  else .HOLD

theorem canceled_or_overridden_staging_holds (input : StagingWakeInput)
    (blocked : input.cancelRequested = true ∨ input.qcOverridden = true) :
    stagingWakeDecision input = .HOLD := by
  rcases blocked with canceled | overridden <;> simp [stagingWakeDecision, *]

/-- The selector cannot request fresh staging across a recorded START or a
gap in the durable prefix. -/
theorem unstarted_wake_requires_pristine_suffix (input : StagingWakeInput)
    (wake : stagingWakeDecision input = .RESUME_UNSTARTED) :
    input.allowUnstarted = true ∧
    ∃ done pending start await,
      input.stepLog = done ++ pending ++ [start, await] ∧
      done.length = input.doneSteps.toNat ∧
      done.all (doneCreate input.bitmovinAccountId) = true ∧
      pending.all (fun entry => isCreate entry && pristine entry) = true ∧
      pristine start = true ∧ pristine await = true := by
  unfold stagingWakeDecision at wake
  split at wake <;> try contradiction
  split at wake <;> try contradiction
  rename_i await start rest journal
  dsimp only at wake
  split at wake <;> try contradiction
  split at wake
  · rename_i accepted
    simp only [mayResumeUnstarted, Bool.and_eq_true, decide_eq_true_eq] at accepted
    obtain ⟨⟨⟨⟨⟨enabled, bounds⟩, done⟩, pending⟩, cleanStart⟩, cleanAwait⟩ := accepted
    have assembled : input.stepLog = rest.reverse ++ [start, await] := by
      simpa [List.reverse_cons, List.append_assoc] using congrArg List.reverse journal
    refine ⟨enabled, rest.reverse.take input.doneSteps.toNat,
      rest.reverse.drop input.doneSteps.toNat, start, await, ?_, ?_,
      done, pending, cleanStart, cleanAwait⟩
    · simpa only [← List.append_assoc, List.take_append_drop] using assembled
    · simp only [List.length_take, List.length_reverse]
      apply Nat.min_eq_left
      have upper := bounds.2
      simp only [List.length_reverse] at upper
      omega
  · split at wake <;> try contradiction
    split at wake <;> contradiction

/-- A wake after durable START can only name the stored encoding, supported
by a matching CREATE and the same START and AWAIT journal references. -/
theorem polling_wake_retains_confirmed_encoding (input : StagingWakeInput) (id : String)
    (wake : stagingWakeDecision input = .POLL_RETAINED id) :
    input.bitmovinEncodingId = some id ∧
    ∃ prep start await,
      input.stepLog = prep ++ [start, await] ∧
      confirmedStarted start = true ∧
      (hasStatus await "PENDING" || hasStatus await "RUNNING") = true ∧
      ∃ entry ∈ prep, matchesRetainedEncoding start await (some id) entry = true := by
  unfold stagingWakeDecision at wake
  split at wake <;> try contradiction
  split at wake <;> try contradiction
  rename_i await start rest journal
  dsimp only at wake
  split at wake <;> try contradiction
  rename_i tailMatches
  split at wake <;> try contradiction
  split at wake <;> try contradiction
  rename_i accepted
  split at wake <;> try contradiction
  rename_i recorded bound
  have same : recorded = id := StagingWakeDecision.POLL_RETAINED.inj wake
  subst recorded
  simp only [mayPollRetained, Bool.and_eq_true] at accepted
  obtain ⟨⟨⟨_, _⟩, confirmed⟩, waiting⟩ := accepted
  simp only [Bool.and_eq_true, List.any_eq_true] at tailMatches
  obtain ⟨_, ⟨entry, member, boundEntry⟩⟩ := tailMatches
  have assembled : input.stepLog = rest.reverse ++ [start, await] := by
    simpa [List.reverse_cons, List.append_assoc] using congrArg List.reverse journal
  exact ⟨bound, rest.reverse, start, await, assembled, confirmed, waiting,
    entry, member, by simpa [bound] using boundEntry⟩

end bitovp.FileQc
