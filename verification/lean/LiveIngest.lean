import Lean

/- Independent v4 expectations. Live and socket behavior are not modeled here. -/
namespace Ingest
structure Row where
  id : String
  transport : String
  names : List String
  deriving Lean.ToJson, DecidableEq

def one (id : String) : Row := ⟨id, "REDUNDANT_RTMP", ["primary"]⟩
def old : List Row := [one "standard", one "mediapackage-v1",
  ⟨"cmaf-abr","RTMP",[]⟩, one "msl5", ⟨"moq","RTMP",[]⟩]
def additions : List Row := [one "ott-1080p-abr", one "ott-1080p60-sports",
  one "low-latency-fmp4", ⟨"srt-redundant","SRT",[]⟩,
  ⟨"redundant-rtmps-dvr","REDUNDANT_RTMP",["primary","backup"]⟩,
  one "scte35-ad-dvr", one "live-archive-mp4", one "cmaf-abr-30fps"]
def profiles := old ++ additions
def fixed (r : Row) : Bool := r.transport == "REDUNDANT_RTMP"
theorem defaultCounts :
  profiles.length = 13 ∧ (profiles.map Row.id).Nodup ∧
  (profiles.filter fixed).length = 10 ∧
  (additions.filter fixed).length = 7 ∧
  (additions.filter (!fixed ·)).map Row.id = ["srt-redundant"] := by decide
theorem pointCounts :
    (profiles.map fun r => r.names.length) = [1,1,0,1,0,1,1,1,0,2,1,1,1] ∧
    (profiles.filter (fun r => r.names.length == 2)).map Row.id = ["redundant-rtmps-dvr"] := by decide

inductive Evidence where | free | sameVerified | other | unknown
  deriving DecidableEq
inductive Phase where | fresh | resume | reconcile
  deriving DecidableEq
/-- Bound keys can only pass a verified same-run resume. An unknown dispatch may be reconciled only. -/
def maySend (phase : Phase) (own : Bool) (ev : Evidence) : Bool :=
  own && match phase, ev with
  | .fresh, .free | .resume, .free | .resume, .sameVerified => true
  | _, _ => false
theorem freshNeedsFree (own : Bool) (ev : Evidence)
    (h : maySend .fresh own ev) : own = true ∧ ev = .free := by
  cases own <;> cases ev <;> simp_all [maySend]
theorem failClosed (phase : Phase) (own : Bool) :
    maySend phase own .other = false ∧ maySend phase own .unknown = false := by
  cases phase <;> cases own <;> decide
theorem uncertainCannotSend (own : Bool) (ev : Evidence) :
    maySend .reconcile own ev = false := by cases own <;> cases ev <;> decide
theorem noCrossRun (phase : Phase) (ev : Evidence) :
    maySend phase false ev = false := by simp [maySend]
def decisions := [Phase.fresh, .resume, .reconcile].flatMap fun phase =>
  [false, true].flatMap fun own =>
    [Evidence.free, .sameVerified, .other, .unknown].map (maySend phase own)
end Ingest
def main : IO Unit := IO.println (Lean.toJson (Ingest.profiles, Ingest.decisions)).compress
