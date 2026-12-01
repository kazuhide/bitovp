import Lean

namespace BitOVP.PostFieldCoverage

open Lean

abbrev FieldKey := String × String

def guiFields (writable gui : List FieldKey) :=
  writable.filter (fun key => decide (key ∈ gui))

def automaticFields (writable gui automatic : List FieldKey) :=
  writable.filter (fun key => decide (key ∈ automatic ∧ key ∉ gui))

theorem mem_guiFields {key : FieldKey} {writable gui : List FieldKey} :
    key ∈ guiFields writable gui ↔ key ∈ writable ∧ key ∈ gui := by
  simp [guiFields]

theorem mem_automaticFields {key : FieldKey} {writable gui automatic : List FieldKey} :
    key ∈ automaticFields writable gui automatic ↔
      key ∈ writable ∧ key ∈ automatic ∧ key ∉ gui := by
  simp [automaticFields]

theorem modes_disjoint (writable gui automatic : List FieldKey) (key : FieldKey) :
    key ∈ guiFields writable gui → key ∉ automaticFields writable gui automatic := by
  intro inGui inAutomatic
  exact (mem_automaticFields.mp inAutomatic).2.2 (mem_guiFields.mp inGui).2

def missing (required covered : List FieldKey) :=
  required.filter (fun key => decide (key ∉ covered))

theorem mem_missing {key : FieldKey} {required covered : List FieldKey} :
    key ∈ missing required covered ↔ key ∈ required ∧ key ∉ covered := by
  simp [missing]

structure Census where
  writable : List FieldKey
  gui : List FieldKey
  automatic : List FieldKey
  requiredGui : List FieldKey
  requiredAutomatic : List FieldKey
  deriving FromJson

structure Projection where
  writable : Nat
  gui : Nat
  automatic : Nat
  missingGui : List FieldKey
  missingAutomatic : List FieldKey
  deriving ToJson

def inScope (key : FieldKey) : Bool :=
  let (operation, field) := key
  let isMuxing := operation.startsWith "encoding.encodings.muxings."
  let excludedOperation :=
    operation.startsWith "encoding.manifests.smooth." ||
    operation == "encoding.inputs.sftp.create" ||
    operation == "encoding.outputs.sftp.create" ||
    operation.startsWith "encoding.encodings.muxings.progressiveWebm.drm." ||
    operation == "encoding.manifests.dash.periods.adaptationsets.representations.cmaf.contentprotection.create" ||
    (isMuxing && (operation.endsWith ".drm.marlin.create" ||
      operation.endsWith ".drm.primetime.create"))
  let excludedField :=
    (operation == "encoding.encodings.start" && field.startsWith "trimming.") ||
    (operation == "encoding.manifests.hls.media.subtitles.create" && field == "drmId") ||
    (operation == "encoding.encodings.streams.create" && field.startsWith "outputs[].") ||
    (isMuxing && operation.endsWith ".drm.cenc.create" &&
      (field == "marlin" || field == "enablePiffCompatibility")) ||
    (operation == "encoding.encodings.muxings.progressiveTs.drm.aes.create" && field == "iv")
  !excludedOperation && !excludedField &&
    (match (field.splitOn ".").getLast? with
    | some "name" | some "description" => false
    | some "customData" => operation == "encoding.encodings.create"
    | _ => true)

def project (census : Census) : Projection :=
  let writable := census.writable.filter inScope
  let gui := guiFields writable census.gui
  let automatic := automaticFields writable census.gui census.automatic
  { writable := writable.length
    gui := gui.length
    automatic := automatic.length
    missingGui := missing (census.requiredGui.filter inScope) gui
    missingAutomatic := missing (census.requiredAutomatic.filter inScope) (gui ++ automatic) }

end BitOVP.PostFieldCoverage

open Lean BitOVP.PostFieldCoverage in
def main : IO Unit := do
  let input ← (← IO.getStdin).readToEnd
  match Json.parse input >>= fun json => fromJson? (α := List Census) json with
  | .error message => throw (IO.userError message)
  | .ok cases => IO.println (toJson (cases.map project)).compress
