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

def project (census : Census) : Projection :=
  let gui := guiFields census.writable census.gui
  let automatic := automaticFields census.writable census.gui census.automatic
  { writable := census.writable.length
    gui := gui.length
    automatic := automatic.length
    missingGui := missing census.requiredGui gui
    missingAutomatic := missing census.requiredAutomatic (gui ++ automatic) }

end BitOVP.PostFieldCoverage

open Lean BitOVP.PostFieldCoverage in
def main : IO Unit := do
  let input ← (← IO.getStdin).readToEnd
  match Json.parse input >>= fun json => fromJson? (α := List Census) json with
  | .error message => throw (IO.userError message)
  | .ok cases => IO.println (toJson (cases.map project)).compress
