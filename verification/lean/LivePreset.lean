import Lean

/-! Projection of the wizard presets after supplying credentials.
    Compare with compiled operations via apps/web/scripts/verify-live-presets.ts.
    Times are integer milliseconds, frames and Hz. No encoder or origin is assumed reachable. -/
namespace bitovp.LivePreset
set_option autoImplicit false

inductive Preset where
  | standard | mediaV1 | mediaV2 | msl5 | moq
  | ott1080pAbr | ott1080p60Sports | lowLatencyFmp4 | srtRedundant | redundantRtmpsDvr | scte35AdDvr | liveArchiveMp4 | mediaV2N30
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
  hasArchive : Bool
  scte35 : Bool
  deriving Lean.ToJson

def contract : Preset → Delivery
  | .standard => ⟨"standard", "S3", ["FMP4","FMP4"], ["HLS"], 1, false, 6000, 30, 0, none, false, false⟩
  | .mediaV1 => ⟨"mediapackage-v1", "GENERIC_S3", ["TS"], ["HLS"], 1, true, 6000, 30, 0, some 60000, false, false⟩
  | .mediaV2 => ⟨"cmaf-abr", "LIVE_MEDIA_INGEST", ["CMAF","CMAF","CMAF"], [], 2, false, 1920, 25, 48, none, false, false⟩
  | .msl5 => ⟨"msl5", "AKAMAI_MSL", ["FMP4","FMP4"], ["HLS","DASH"], 1, false, 6000, 30, 0, none, false, false⟩
  | .moq => ⟨"moq", "MOQ", ["FMP4","FMP4"], [], 1, false, 200, 30, 6, none, false, false⟩
  | .ott1080pAbr => ⟨"ott-1080p-abr", "S3", ["FMP4", "FMP4", "FMP4", "FMP4", "FMP4"], ["HLS", "DASH"], 4, false, 4000, 30, 120, some 120000, false, false⟩
  | .ott1080p60Sports => ⟨"ott-1080p60-sports", "S3", ["FMP4", "FMP4", "FMP4", "FMP4"], ["HLS", "DASH"], 3, false, 2000, 60, 120, some 120000, false, false⟩
  | .lowLatencyFmp4 => ⟨"low-latency-fmp4", "S3", ["FMP4", "FMP4", "FMP4", "FMP4"], ["HLS", "DASH"], 3, false, 2000, 30, 60, some 60000, false, false⟩
  | .srtRedundant => ⟨"srt-redundant", "S3", ["FMP4", "FMP4", "FMP4", "FMP4"], ["HLS", "DASH"], 3, false, 4000, 30, 120, some 120000, false, false⟩
  | .redundantRtmpsDvr => ⟨"redundant-rtmps-dvr", "S3", ["FMP4", "FMP4", "FMP4", "FMP4"], ["HLS", "DASH"], 3, false, 4000, 30, 120, some 600000, false, false⟩
  | .scte35AdDvr => ⟨"scte35-ad-dvr", "S3", ["FMP4", "FMP4", "FMP4", "FMP4"], ["HLS", "DASH"], 3, false, 4000, 30, 120, some 300000, false, true⟩
  | .liveArchiveMp4 => ⟨"live-archive-mp4", "S3", ["FMP4", "FMP4", "FMP4", "FMP4", "MP4"], ["HLS", "DASH"], 3, false, 4000, 30, 120, some 300000, true, false⟩
  | .mediaV2N30 => ⟨"cmaf-abr-30fps", "LIVE_MEDIA_INGEST", ["CMAF", "CMAF", "CMAF", "CMAF"], [], 3, false, 1600, 30, 48, none, false, false⟩

theorem tracksAccountedFor (p : Preset) :
    (contract p).containers.length + (if (contract p).muxedAudio then 1 else 0)
      = (contract p).videoCount + 1 + (if (contract p).hasArchive then 1 else 0) := by
  cases p <;> decide

theorem manifestFree (p : Preset) :
    (contract p).manifests = [] ↔ p = .mediaV2 ∨ p = .mediaV2N30 ∨ p = .moq := by
  cases p <;> decide

theorem alignedFixedGop (p : Preset) (fixed : 0 < (contract p).fixedGop) :
    (contract p).segmentMs * (contract p).frameRate = 1000 * (contract p).fixedGop := by
  cases p <;> simp [contract] at fixed ⊢

theorem v1WindowFits :
    let d := contract .mediaV1
    let w := d.hlsWindowMs.getD 0
    0 < w ∧ w ≤ 256 * d.segmentMs := by
  decide

theorem alignedV2Audio :
    (contract .mediaV2).segmentMs * 48000 = 90 * 1024 * 1000 ∧
    (contract .mediaV2N30).segmentMs * 48000 = 75 * 1024 * 1000 := by
  decide

theorem scte35UsesFmp4 (p : Preset) (active : (contract p).scte35 = true) :
    "CMAF" ∉ (contract p).containers ∧ "FMP4" ∈ (contract p).containers := by
  cases p <;> simp [contract] at active ⊢

def rows := [Preset.standard, .mediaV1, .mediaV2, .msl5, .moq, .ott1080pAbr, .ott1080p60Sports, .lowLatencyFmp4, .srtRedundant, .redundantRtmpsDvr, .scte35AdDvr, .liveArchiveMp4, .mediaV2N30].map contract
end bitovp.LivePreset

def main : IO Unit :=
  IO.println (Lean.toJson bitovp.LivePreset.rows).compress
