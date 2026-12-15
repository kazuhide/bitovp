import Lean.Data.Json

/-!
Evidence policy for the MoQ WebM preview. The browser supplies a local recorder
result for the selected session, if known. History and document binding govern
access to the recording. A start event alone cannot establish a save outcome.

Run the exhaustive comparison with TypeScript from the repository root:
ELAN_TOOLCHAIN=leanprover/lean4:v4.36.0 MOQ_ARCHIVE_LEAN=1 \
pnpm --filter @bitovp/web exec vitest run src/lib/moq-player/archive-status.test.ts
-/
namespace bitovp.MoqPlaybackArchive

set_option autoImplicit false

inductive Recorder where
  | recording | saving | saved | unsupported | empty | failed | unconfirmed
  deriving DecidableEq

inductive Status where
  | ready | playbackFailed | unavailable | startedOnly | missing
  | reported (state : Recorder)
  deriving DecidableEq

def status (metadata bound mediaError started : Bool) (receipt : Option Recorder) : Status :=
  match metadata, bound, mediaError, receipt with
  | true, true, false, _ => .ready
  | true, true, true, _ => .playbackFailed
  | true, false, _, _ => .unavailable
  | false, _, _, some state => .reported state
  | false, _, _, none => if started then .startedOnly else .missing

theorem readyRequiresBoundMetadata (m b e s : Bool) (r : Option Recorder) :
    status m b e s r = .ready ↔ m = true ∧ b = true ∧ e = false := by
  cases m <;> cases b <;> cases e <;> cases r <;> cases s <;> simp [status]

theorem missingRequiresNoEvidence (m b e s : Bool) (r : Option Recorder) :
    status m b e s r = .missing ↔ m = false ∧ s = false ∧ r = none := by
  cases m <;> cases b <;> cases e <;> cases r <;> cases s <;> simp [status]

theorem recordedBeatsStaleLocalResult (b e s : Bool) (r : Recorder) :
    status true b e s (some r) = status true b e s none := by
  cases b <;> cases e <;> rfl

theorem playbackErrorIsDistinct (s : Bool) (r : Option Recorder) :
    status true true true s r = .playbackFailed := rfl

theorem startAloneDoesNotResolve (b e : Bool) :
    status false b e true none = .startedOnly := rfl

theorem preserveLocalEvidence (b e s : Bool) (r : Recorder) :
    status false b e s (some r) = .reported r := rfl

private def Recorder.key : Recorder → String
  | .recording => "recording"
  | .saving => "saving"
  | .saved => "saved"
  | .unsupported => "unsupported"
  | .empty => "empty"
  | .failed => "failed"
  | .unconfirmed => "unconfirmed"

private def Status.key : Status → String
  | .ready => "ready"
  | .playbackFailed => "playbackFailed"
  | .unavailable => "unavailable"
  | .startedOnly => "startedOnly"
  | .missing => "missing"
  | .reported r => r.key

def casesJson : Lean.Json :=
  let flags := [false, true]
  let receipts : List (Option Recorder) := [
    none, some .recording, some .saving, some .saved, some .unsupported,
    some .empty, some .failed, some .unconfirmed
  ]
  let cases := flags.flatMap fun m => flags.flatMap fun b => flags.flatMap fun e =>
    flags.flatMap fun s => receipts.map fun r =>
      Lean.Json.mkObj [
        ("hasMetadata", Lean.toJson m),
        ("hasBoundUrl", Lean.toJson b),
        ("mediaError", Lean.toJson e),
        ("captureStarted", Lean.toJson s),
        ("local", r.map (fun state => Lean.Json.str state.key) |>.getD .null),
        ("expected", .str (status m b e s r).key)
      ]
  .arr cases.toArray

end bitovp.MoqPlaybackArchive

def main : IO Unit :=
  IO.println bitovp.MoqPlaybackArchive.casesJson.compress
