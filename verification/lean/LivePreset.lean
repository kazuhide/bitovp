import Lean

/-! Projection of the wizard presets after supplying credentials.
    Compare with compiled operations via apps/web/scripts/verify-live-presets.ts.
    Times are integer milliseconds, frames and Hz. No encoder or origin is assumed reachable. -/
namespace bitovp.LivePreset
set_option autoImplicit false

inductive Preset where
  | standard | mediaV1 | mediaV2 | msl5 | moq
  deriving DecidableEq

structure Delivery where
  id : String
  output : String
  containers : List String
  manifests : List String
  videoCount : Nat
  muxedAudio : Bool
  segmentMs : Nat
  frameRate : Nat
  fixedGop : Nat
  hlsWindowMs : Option Nat
  deriving Lean.ToJson

def contract : Preset → Delivery
  | .standard => ⟨"standard", "S3", ["FMP4","FMP4"], ["HLS"], 1, false, 6000, 30, 0, none⟩
  | .mediaV1 => ⟨"mediapackage-v1", "GENERIC_S3", ["TS"], ["HLS"], 1, true, 6000, 30, 0, some 60000⟩
  | .mediaV2 => ⟨"cmaf-abr", "LIVE_MEDIA_INGEST", ["CMAF","CMAF","CMAF"], [], 2, false, 1920, 25, 48, none⟩
  | .msl5 => ⟨"msl5", "AKAMAI_MSL", ["FMP4","FMP4"], ["HLS","DASH"], 1, false, 6000, 30, 0, none⟩
  | .moq => ⟨"moq", "MOQ", ["FMP4","FMP4"], [], 1, false, 200, 30, 6, none⟩

theorem tracksAccountedFor (p : Preset) :
    (contract p).containers.length + (if (contract p).muxedAudio then 1 else 0)
      = (contract p).videoCount + 1 := by
  cases p <;> decide

theorem manifestFree (p : Preset) :
    (contract p).manifests = [] ↔ p = .mediaV2 ∨ p = .moq := by
  cases p <;> decide

theorem alignedFixedGop (p : Preset) (fixed : 0 < (contract p).fixedGop) :
    (contract p).segmentMs * (contract p).frameRate = 1000 * (contract p).fixedGop := by
  cases p <;> simp [contract] at fixed ⊢

theorem v1WindowFits :
    let d := contract .mediaV1
    let w := d.hlsWindowMs.getD 0
    0 < w ∧ w ≤ 256 * d.segmentMs := by
  decide

theorem alignedV2Audio : (contract .mediaV2).segmentMs * 48000 = 90 * 1024 * 1000 := by
  decide

def rows := [Preset.standard, .mediaV1, .mediaV2, .msl5, .moq].map contract
end bitovp.LivePreset

def main : IO Unit :=
  IO.println (Lean.toJson bitovp.LivePreset.rows).compress
