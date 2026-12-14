import FileQc.SignalAggregation

open Lean

namespace bitovp.FileQc

structure RemediationAvcRequest where
  encoder : String
  pixelFormat : String
  interlaced : Bool
  intra : Bool
  deriving FromJson, ToJson

structure RemediationAvcPlan where
  encoder : String
  profile : Option String
  surface : String
  intra : Bool
  deriving ToJson

/-- Map the requested decoded format to an AVC profile and a device input layout. -/
private def avcLayout (pixelFormat : String) (interlaced : Bool) : Option (Option String × String) :=
  match pixelFormat with
  | "yuv420p" => some (some "high", "nv12")
  | "yuv420p10le" => some (none, "p010le")
  | "yuv422p" => some (some "high422", "nv16")
  | "yuv422p10le" => some (some "high422", "p210le")
  | "yuv444p" => if interlaced then none else some (some "high444p", "yuv444p")
  | "yuv444p10le" => if interlaced then none else some (some "high444p", "yuv444p10msble")
  | _ => none

def planRemediationAvc (i : RemediationAvcRequest) : Option RemediationAvcPlan :=
  if (i.encoder = "h264_nvenc" ∨
      ((i.encoder = "h264_vaapi" ∨ i.encoder = "h264_videotoolbox") ∧
       i.intra = false ∧ i.interlaced = false ∧ i.pixelFormat = "yuv420p")) ∧
      (i.intra = false ∨ i.pixelFormat = "yuv422p" ∨ i.pixelFormat = "yuv422p10le") then
    (avcLayout i.pixelFormat i.interlaced).map fun (profile, surface) =>
      ⟨i.encoder, profile, surface, i.intra⟩
  else none

theorem accepted_avc_preserves_hardware (i : RemediationAvcRequest) (p : RemediationAvcPlan)
    (accepted : planRemediationAvc i = some p) :
    p.encoder = i.encoder ∧ p.intra = i.intra ∧
      (p.encoder = "h264_nvenc" ∨ p.encoder = "h264_vaapi" ∨ p.encoder = "h264_videotoolbox") := by
  unfold planRemediationAvc at accepted
  split at accepted
  · rename_i allowed
    obtain ⟨_, _, rfl⟩ := Option.map_eq_some_iff.mp accepted
    exact ⟨rfl, rfl, allowed.1.imp_right And.left⟩
  · contradiction

theorem accepted_intra_preserves_422_depth (i : RemediationAvcRequest) (p : RemediationAvcPlan)
    (intra : i.intra = true) (accepted : planRemediationAvc i = some p) :
    p.encoder = "h264_nvenc" ∧ p.profile = some "high422" ∧
      ((i.pixelFormat = "yuv422p" ∧ p.surface = "nv16") ∨
       (i.pixelFormat = "yuv422p10le" ∧ p.surface = "p210le")) := by
  unfold planRemediationAvc at accepted
  split at accepted
  · rename_i allowed
    simp [intra] at allowed
    obtain ⟨hw, depth | depth⟩ := allowed <;>
      simp [depth, avcLayout] at accepted <;> subst p <;> simp [hw, depth]
  · contradiction

structure RemediationAvcTarget where
  pixelFormat : String
  range : Option String
  order : Option ScanOrder
  intra : Bool
  deriving FromJson, ToJson

structure RemediationAvcOutput where
  codec : Option String
  profile : Option String
  pixelFormat : Option String
  range : Option String
  orders : List ScanOrder
  deriving FromJson, ToJson

structure RemediationAvcCheck where
  target : RemediationAvcTarget
  output : RemediationAvcOutput
  deriving FromJson, ToJson

private def observedProfile (target : RemediationAvcTarget) : Option String :=
  if target.intra then
    if target.pixelFormat = "yuv422p" ∨ target.pixelFormat = "yuv422p10le" then
      some "High 4:2:2 Intra"
    else none
  else
    match target.pixelFormat with
    | "yuv420p" => some "High"
    | "yuv420p10le" => some "High 10"
    | "yuv422p" | "yuv422p10le" => some "High 4:2:2"
    | "yuv444p" | "yuv444p10le" => some "High 4:4:4 Predictive"
    | _ => none

def matchesRemediationAvc (i : RemediationAvcCheck) : Bool :=
  let expected := i.target.order <|> i.output.orders.head?
  decide (i.output.codec = some "h264" ∧
    i.output.profile ≠ none ∧ i.output.profile = observedProfile i.target ∧
    i.output.pixelFormat = some i.target.pixelFormat ∧
    (i.target.range ≠ none → i.output.range = i.target.range) ∧
    i.output.orders ≠ [] ∧ ∀ order ∈ i.output.orders, some order = expected)

theorem accepted_avc_requires_evidence (i : RemediationAvcCheck)
    (accepted : matchesRemediationAvc i = true) :
    i.output.codec = some "h264" ∧
    (i.target.intra = true → i.output.profile = some "High 4:2:2 Intra") ∧
    (i.target.pixelFormat = "yuv420p10le" → i.output.profile = some "High 10") ∧
    i.output.pixelFormat = some i.target.pixelFormat ∧
    (i.target.range ≠ none → i.output.range = i.target.range) ∧
    i.output.orders ≠ [] ∧
    ∀ order ∈ i.output.orders, some order = (i.target.order <|> i.output.orders.head?) := by
  unfold matchesRemediationAvc at accepted
  obtain ⟨codec, measured, profile, layout, range, orders⟩ := of_decide_eq_true accepted
  refine ⟨codec, ?_, ?_, layout, range, orders⟩
  · intro intra
    simp [observedProfile, intra] at profile
    split at profile
    · exact profile
    · contradiction
  · intro p010
    cases intra : i.target.intra <;> simp [observedProfile, intra, p010] at profile
    · exact profile
    · contradiction

end bitovp.FileQc
