import Lean

namespace bitovp.LiveDvrSelection

open Lean

inductive Protocol where
  | HLS | DASH
  deriving FromJson

inductive Packaging where
  | FMP4 | CMAF | TS | MP4
  deriving DecidableEq, FromJson

inductive Family where
  | audio | video
  deriving FromJson

structure Rendition where
  key : String
  role : Family
  /-- The assigned HLS URI. The fixtures supply it independently of the compiler. -/
  uri : String
  deriving FromJson

structure Muxing where
  key : String
  streamKey : String
  kind : Packaging
  cadenceMs : Nat
  deriving FromJson

inductive SubtitlePackaging where
  | CHUNKED_TEXT | FMP4 | CMAF
  deriving FromJson

inductive SubtitleInput where
  | BITMAP | TTML
  deriving FromJson

structure Dvb where
  key : String
  inputFormat : SubtitleInput
  packaging : SubtitlePackaging
  cadenceMs : Nat
  deriving FromJson

inductive MediaKind where
  | VIDEO | VTT | CLOSED_CAPTIONS
  deriving FromJson

structure HlsMedia where
  kind : MediaKind
  muxingKey : Option String
  uri : Option String
  deriving FromJson

structure Manifest where
  key : String
  protocol : Protocol
  videoPin : Option Packaging
  audioPin : Option Packaging
  encrypted : Bool
  media : List HlsMedia
  deriving FromJson

structure Plan where
  renditions : List Rendition
  muxings : List Muxing
  dvb : List Dvb
  manifests : List Manifest
  deriving FromJson

inductive Source where
  | muxing (row : Muxing)
  | dvb (track : Dvb)

structure SegmentList where
  identity : String
  source : Source

def cadenceMs (row : SegmentList) : Nat :=
  match row.source with
  | .muxing muxing => muxing.cadenceMs
  | .dvb track => track.cadenceMs

def muxingKey (row : SegmentList) : String :=
  match row.source with
  | .muxing muxing => muxing.key
  | .dvb track => "dvb:" ++ track.key

def resolvesIn (plan : Plan) (row : SegmentList) : Prop :=
  match row.source with
  | .muxing muxing => muxing ∈ plan.muxings
  | .dvb track => track ∈ plan.dvb

def containers : Protocol → List Packaging
  | .HLS => [.FMP4, .TS]
  | .DASH => [.FMP4, .CMAF]

def ordinaryIdentity (plan : Plan) (manifest : Manifest) (muxing : Muxing) : Option String := do
  let rendition ← plan.renditions.find? (fun r => r.key == muxing.streamKey)
  let pin := match rendition.role with
    | .audio => manifest.audioPin
    | .video => manifest.videoPin
  if muxing.kind ∈ containers manifest.protocol ∧ (pin = none ∨ pin = some muxing.kind) then
    some (match manifest.protocol with
      | .HLS => "playlist:" ++ rendition.uri
      | .DASH => "representation:" ++ muxing.key)
  else none

def dvbIdentity (manifest : Manifest) (track : Dvb) : Option String :=
  if manifest.encrypted then none else
    match manifest.protocol, track.inputFormat, track.packaging with
    | .HLS, .BITMAP, .CHUNKED_TEXT
    | .HLS, .TTML, .FMP4
    | .HLS, .TTML, .CMAF => some ("playlist:subtitles_" ++ track.key ++ ".m3u8")
    | .HLS, _, _ => none
    | .DASH, _, _ => some ("representation:dvb:" ++ track.key)

def collect (rows : List α) (source : α → Source) (identity : α → Option String) :
    List SegmentList :=
  rows.filterMap (fun row => (identity row).map (fun key => ⟨key, source row⟩))

def ordinary (plan : Plan) (manifest : Manifest) : List SegmentList :=
  collect plan.muxings Source.muxing (ordinaryIdentity plan manifest)

def subtitles (plan : Plan) (manifest : Manifest) : List SegmentList :=
  collect plan.dvb Source.dvb (dvbIdentity manifest)

def additionalEntry (plan : Plan) (media : HlsMedia) : Option SegmentList :=
  match media.kind, media.muxingKey, media.uri with
  | .VIDEO, some key, some uri => do
    let muxing ← plan.muxings.find? (fun row => row.key == key)
    if muxing.kind ∈ containers .HLS then some ⟨"playlist:" ++ uri, .muxing muxing⟩ else none
  | _, _, _ => none

def additional (plan : Plan) (manifest : Manifest) : List SegmentList :=
  match manifest.protocol with
  | .HLS => manifest.media.filterMap (additionalEntry plan)
  | .DASH => []

def candidates (plan : Plan) (manifest : Manifest) : List SegmentList :=
  ordinary plan manifest ++ subtitles plan manifest ++ additional plan manifest

private theorem collectSource {rows : List α} {source : α → Source}
    {identity : α → Option String} {entry : SegmentList}
    (member : entry ∈ collect rows source identity) :
    ∃ row ∈ rows, entry.source = source row := by
  obtain ⟨row, inRows, projected⟩ := List.mem_filterMap.mp member
  cases h : identity row with
  | none => simp [h] at projected
  | some key =>
    have equality : (⟨key, source row⟩ : SegmentList) = entry := by simpa [h] using projected
    exact ⟨row, inRows, (congrArg SegmentList.source equality).symm⟩

private theorem additionalResolves {plan : Plan} {media : HlsMedia} {entry : SegmentList}
    (emitted : additionalEntry plan media = some entry) : resolvesIn plan entry := by
  rcases media with ⟨kind, key, uri⟩
  cases kind <;> cases key <;> cases uri <;> simp [additionalEntry] at emitted
  rename_i key uri
  cases found : plan.muxings.find? (fun row => row.key == key) with
  | none => simp [found] at emitted
  | some muxing =>
    simp only [found, Option.bind] at emitted
    split at emitted
    · cases emitted
      exact List.mem_of_find?_eq_some found
    · simp at emitted

theorem candidatesResolve {plan : Plan} {manifest : Manifest} {entry : SegmentList}
    (member : entry ∈ candidates plan manifest) : resolvesIn plan entry := by
  simp only [candidates, List.mem_append] at member
  rcases member with (implicitEntry | subtitleEntry) | explicitEntry
  · obtain ⟨muxing, existsInPlan, origin⟩ := collectSource implicitEntry
    simpa [resolvesIn, origin] using existsInPlan
  · obtain ⟨track, existsInPlan, origin⟩ := collectSource subtitleEntry
    simpa [resolvesIn, origin] using existsInPlan
  · cases h : manifest.protocol with
    | HLS =>
      obtain ⟨media, _, emitted⟩ := List.mem_filterMap.mp
        (show entry ∈ manifest.media.filterMap (additionalEntry plan) from by
          simpa [additional, h] using explicitEntry)
      exact additionalResolves (media := media) emitted
    | DASH => simp [additional, h] at explicitEntry

/-- Keep the first position for an identity and the shortest observed cadence.
    Duplicate writers are rejected separately by Live plan validation. -/
def insertSequence (entry : SegmentList) : List SegmentList → List SegmentList
  | [] => [entry]
  | head :: tail =>
    if entry.identity = head.identity then
      (if cadenceMs entry < cadenceMs head then entry else head) :: tail
    else head :: insertSequence entry tail

private theorem insertMember (entry : SegmentList) (seen : List SegmentList) {row : SegmentList}
    (member : row ∈ insertSequence entry seen) : row = entry ∨ row ∈ seen := by
  induction seen with
  | nil => simpa [insertSequence] using member
  | cons head tail ih =>
    by_cases same : entry.identity = head.identity
    · by_cases faster : cadenceMs entry < cadenceMs head <;>
        simp_all [insertSequence, List.mem_cons]
      all_goals grind
    · simp [insertSequence, same] at member
      rcases member with eq | below
      · exact Or.inr (List.mem_cons.mpr (Or.inl eq))
      · exact (ih below).imp_right (List.mem_cons_of_mem _)

private theorem insertUnique (entry : SegmentList) (seen : List SegmentList)
    (unique : (seen.map SegmentList.identity).Nodup) :
    ((insertSequence entry seen).map SegmentList.identity).Nodup := by
  induction seen with
  | nil => simp [insertSequence]
  | cons head tail ih =>
    obtain ⟨headUnique, tailUnique⟩ := List.nodup_cons.mp unique
    by_cases same : entry.identity = head.identity
    · by_cases faster : cadenceMs entry < cadenceMs head <;>
        simpa [insertSequence, same, faster] using unique
    · simp only [insertSequence, ite_eq_right same, List.map_cons, List.nodup_cons]
      refine ⟨?_, ih tailUnique⟩
      intro duplicate
      obtain ⟨row, member, id⟩ := List.mem_map.mp duplicate
      rcases insertMember entry tail member with new | old
      · exact same (new ▸ id)
      · exact headUnique (List.mem_map.mpr ⟨row, old, id⟩)

def select (plan : Plan) (manifest : Manifest) : List SegmentList :=
  (candidates plan manifest).foldl (fun seen entry => insertSequence entry seen) []

private theorem foldMember (rows seen : List SegmentList) {row : SegmentList}
    (member : row ∈ rows.foldl (fun seen entry => insertSequence entry seen) seen) :
    row ∈ rows ∨ row ∈ seen := by
  induction rows generalizing seen with
  | nil => exact Or.inr member
  | cons head tail ih =>
    rcases ih (insertSequence head seen) member with below | accumulated
    · exact Or.inl (List.mem_cons_of_mem head below)
    · exact (insertMember head seen accumulated).imp_left (fun eq =>
        List.mem_cons.mpr (Or.inl eq))

private theorem foldUnique (rows seen : List SegmentList)
    (unique : (seen.map SegmentList.identity).Nodup) :
    ((rows.foldl (fun seen entry => insertSequence entry seen) seen).map
      SegmentList.identity).Nodup := by
  induction rows generalizing seen with
  | nil => exact unique
  | cons head tail ih =>
    exact ih (insertSequence head seen) (insertUnique head seen unique)

private theorem insertIdentity (entry : SegmentList) (seen : List SegmentList) (key : String) :
    key ∈ (insertSequence entry seen).map SegmentList.identity ↔
      key = entry.identity ∨ key ∈ seen.map SegmentList.identity := by
  induction seen with
  | nil => simp [insertSequence]
  | cons head tail ih =>
    by_cases same : entry.identity = head.identity
    · by_cases faster : cadenceMs entry < cadenceMs head <;>
        simp [insertSequence, same, faster]
    · simp [insertSequence, same, ih]
      grind

private theorem foldIdentity (rows seen : List SegmentList) (key : String) :
    key ∈ (rows.foldl (fun seen entry => insertSequence entry seen) seen).map SegmentList.identity ↔
      key ∈ rows.map SegmentList.identity ∨ key ∈ seen.map SegmentList.identity := by
  induction rows generalizing seen with
  | nil => simp
  | cons head tail ih =>
    simp [ih, insertIdentity]
    grind

theorem selectedFromManifest {plan : Plan} {manifest : Manifest} {entry : SegmentList}
    (emitted : entry ∈ select plan manifest) : entry ∈ candidates plan manifest := by
  simpa using foldMember (candidates plan manifest) [] emitted

theorem selectedReferencesResolve {plan : Plan} {manifest : Manifest} {entry : SegmentList}
    (emitted : entry ∈ select plan manifest) : resolvesIn plan entry :=
  candidatesResolve (selectedFromManifest emitted)

theorem selectedIdentityUnique (plan : Plan) (manifest : Manifest) :
    ((select plan manifest).map SegmentList.identity).Nodup :=
  foldUnique (candidates plan manifest) [] (by simp)

theorem selectedIdentitiesExactlyCandidates (plan : Plan) (manifest : Manifest) (key : String) :
    key ∈ (select plan manifest).map SegmentList.identity ↔
      key ∈ (candidates plan manifest).map SegmentList.identity := by
  simpa [select] using foldIdentity (candidates plan manifest) [] key

def asJson (entry : SegmentList) : Json :=
  Json.mkObj [("identity", toJson entry.identity), ("muxingKey", toJson (muxingKey entry)),
    ("cadenceMs", toJson (cadenceMs entry))]

def manifestJson (plan : Plan) (manifest : Manifest) : Json :=
  Json.mkObj [("key", toJson manifest.key),
    ("ordinary", toJson ((ordinary plan manifest).map asJson)),
    ("subtitles", toJson ((subtitles plan manifest).map asJson)),
    ("additional", toJson ((additional plan manifest).map asJson)),
    ("lists", toJson ((select plan manifest).map asJson))]

end bitovp.LiveDvrSelection

open Lean bitovp.LiveDvrSelection in
def main : IO Unit := do
  let stdin ← IO.getStdin
  let input ← stdin.getLine
  let .ok (plans : List Plan) := Json.parse input >>= fromJson?
    | throw (IO.userError "Invalid Live DVR fixture projection")
  IO.println (toJson (plans.map (fun plan => plan.manifests.map (manifestJson plan)))).compress
