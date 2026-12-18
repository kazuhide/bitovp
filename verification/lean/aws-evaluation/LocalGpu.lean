import Lean

/-!
Executable specification of the local GPU admission gate. Each row is compared
with production TypeScript. Other gates (auth, compute budget, codecs and
feature flags) remain independent. No local GPU requirement implies neither
that a task runs locally nor that the machine has sufficient resources.
-/
namespace bitovp.LocalGpu
set_option autoImplicit false

inductive Work where
  | PROBE | TIMELINE_PREPARE | PREVIEW | IMAGE_PREPARE
  | NATIVE_QC_RUNTIME | LOCAL_CLIP_PLANNING
  | NORMALIZE | FEEDER_START | FEEDER_TAKEOVER | LIVE_CAPTURE_VMAF
  | VMAF_LOCAL_AUTO | VMAF_LOCAL_CPU | VMAF_LOCAL_DEFAULT | VMAF_CLOUD
  | LOUDNESS_2PASS_NORMALIZE | REMUX_TIMECODE | REMUX_AUDIO_PASSTHROUGH
  | INVERSE_TELECINE | HARD_TELECINE | PILLARBOX_SCALE_PAD | NORMALIZE_INTERMEDIATE_CODEC
  deriving DecidableEq, Lean.ToJson

def operations : List Work := [
  .PROBE, .TIMELINE_PREPARE, .PREVIEW, .IMAGE_PREPARE,
  .NATIVE_QC_RUNTIME, .LOCAL_CLIP_PLANNING,
  .NORMALIZE, .FEEDER_START, .FEEDER_TAKEOVER, .LIVE_CAPTURE_VMAF,
  .VMAF_LOCAL_AUTO, .VMAF_LOCAL_CPU, .VMAF_LOCAL_DEFAULT, .VMAF_CLOUD,
  .LOUDNESS_2PASS_NORMALIZE, .REMUX_TIMECODE, .REMUX_AUDIO_PASSTHROUGH,
  .INVERSE_TELECINE, .HARD_TELECINE, .PILLARBOX_SCALE_PAD, .NORMALIZE_INTERMEDIATE_CODEC]

theorem complete (work : Work) : work ∈ operations := by cases work <;> decide

/-- No new work represents stopping or releasing an existing job. -/
def permits (gpu : Option Bool) (work : Option Work) : Bool :=
  gpu.getD true || match work with
  | none => true
  | some w => match w with
    | .PROBE | .TIMELINE_PREPARE
    | .VMAF_LOCAL_CPU | .VMAF_LOCAL_DEFAULT | .VMAF_CLOUD
    | .LOUDNESS_2PASS_NORMALIZE | .REMUX_TIMECODE | .REMUX_AUDIO_PASSTHROUGH => true
    | .NATIVE_QC_RUNTIME | .LOCAL_CLIP_PLANNING
    | .PREVIEW | .IMAGE_PREPARE | .NORMALIZE
    | .FEEDER_START | .FEEDER_TAKEOVER | .LIVE_CAPTURE_VMAF | .VMAF_LOCAL_AUTO
    | .INVERSE_TELECINE | .HARD_TELECINE | .PILLARBOX_SCALE_PAD
    | .NORMALIZE_INTERMEDIATE_CODEC => false

theorem legacyUnchanged (w : Option Work) :
    permits none w = true ∧ permits (some true) w = true := by simp [permits]

theorem cleanupAllowed (gpu : Option Bool) : permits gpu none = true := by simp [permits]

theorem cpuBoundary (w : Work) :
    permits (some false) (some w) = false ↔
      w = .NATIVE_QC_RUNTIME ∨ w = .LOCAL_CLIP_PLANNING ∨
      w = .PREVIEW ∨ w = .IMAGE_PREPARE ∨ w = .NORMALIZE ∨
      w = .FEEDER_START ∨ w = .FEEDER_TAKEOVER ∨ w = .LIVE_CAPTURE_VMAF ∨
      w = .VMAF_LOCAL_AUTO ∨ w = .INVERSE_TELECINE ∨ w = .HARD_TELECINE ∨
      w = .PILLARBOX_SCALE_PAD ∨ w = .NORMALIZE_INTERMEDIATE_CODEC := by
  cases w <;> decide

def measurements : List Work :=
  [.VMAF_LOCAL_AUTO, .VMAF_LOCAL_CPU, .VMAF_LOCAL_DEFAULT, .VMAF_CLOUD]

def admitsPlan (gpu : Option Bool) (w : Work) (vmaf psnr banding : Bool) : Bool :=
  !(vmaf || psnr || banding) || permits gpu (some w)

theorem dormant (gpu : Option Bool) (w : Work) :
    admitsPlan gpu w false false false = true := by simp [admitsPlan]

theorem automaticOnly (w : Work) (m : w ∈ measurements) (v p b : Bool) :
    admitsPlan (some false) w v p b = false ↔
      w = .VMAF_LOCAL_AUTO ∧ (v = true ∨ p = true ∨ b = true) := by
  simp [measurements] at m
  rcases m with h|h|h|h <;> subst w <;> cases v <;> cases p <;> cases b <;> decide

structure Case where
  gpu : Option Bool
  work : Work
  mask : Option Nat
  allow : Bool
  deriving Lean.ToJson

def examples : List Case :=
  [none, some false, some true].flatMap fun gpu =>
    operations.flatMap fun op =>
      let direct : Case := ⟨gpu, op, none, permits gpu (some op)⟩
      direct :: (if op ∈ measurements then
        (List.range 8).map fun n =>
          ⟨gpu, op, some n, admitsPlan gpu op (n.testBit 0) (n.testBit 1) (n.testBit 2)⟩
        else [])

end bitovp.LocalGpu

def main : IO Unit :=
  IO.println (Lean.toJson bitovp.LocalGpu.examples).compress
