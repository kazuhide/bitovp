import Lean

/-!
Check typography measured in the rendered Live detail and Grafana pages.
Measurements are CSS pixel values multiplied by 100, after dividing by the
browser's root font scale. Read a snapshot from stdin and report violations.
-/

namespace bitovp.MonitoringTypography

set_option autoImplicit false

structure Sample where
  id : String
  role : String
  size : Nat
  lineHeight : Option Nat
  deriving Lean.FromJson

structure Bounds where
  left : Int
  right : Int
  top : Int
  bottom : Int
  deriving Lean.FromJson

structure HeaderPair where
  id : String
  title : Bounds
  summary : Bounds
  deriving Lean.FromJson

def HeaderPair.overlaps (pair : HeaderPair) : Bool :=
  -- Allow 1 CSS pixel for subpixel rounding and font metrics.
  max pair.title.left pair.summary.left + 100 < min pair.title.right pair.summary.right &&
  max pair.title.top pair.summary.top + 100 < min pair.title.bottom pair.summary.bottom

structure ClippedText where
  id : String
  width : Nat
  height : Nat
  deriving Lean.FromJson

structure Snapshot where
  surface : String
  layoutOverflow : Nat
  summaryHeight : Nat
  closedDisclosures : Nat
  missing : Array String
  text : Array Sample
  headerPairs : Array HeaderPair
  clippedText : Array ClippedText
  deriving Lean.FromJson

private def fixedScale (sample : Sample) (size lineHeight : Nat) : Bool :=
  sample.size == size && sample.lineHeight == some lineHeight

def Sample.fitsScale (sample : Sample) : Bool :=
  match sample.role with
  | "live-group-title" | "live-section-title" => fixedScale sample 1400 2000
  | "live-detail-title" | "live-action" | "live-summary" | "live-detail-value" =>
    fixedScale sample 1200 1600
  | "live-body" => 1000 ≤ sample.size && sample.size ≤ 1400
  | "grafana-column" | "grafana-value" | "grafana-panel-title" | "grafana-stat-value" =>
    1100 ≤ sample.size && sample.size ≤ 1600
  | "grafana-row" => 1600 ≤ sample.size && sample.size ≤ 1850
  | _ => false

private def sameSizeFor (samples : Array Sample) (role : String) : Bool :=
  let sizes := (samples.filter (·.role == role)).map (·.size)
  match sizes[0]? with
  | none => false
  | some first => sizes.all (· == first)

def Snapshot.violations (snapshot : Snapshot) : Array String := Id.run do
  let mut errors := snapshot.missing
  if 100 < snapshot.layoutOverflow then
    errors := errors.push s!"Horizontal overflow: {snapshot.layoutOverflow} hundredths of a CSS pixel"
  if snapshot.closedDisclosures != 0 then
    errors := errors.push s!"Visible disclosures left closed: {snapshot.closedDisclosures}"
  if snapshot.text.isEmpty then
    errors := errors.push "The browser found no measured text"
  for sample in snapshot.text do
    if !sample.fitsScale then
      errors := errors.push s!"{sample.id}: {sample.role}, font size {sample.size}, line height {sample.lineHeight}"
  for pair in snapshot.headerPairs do
    if pair.overlaps then
      errors := errors.push s!"{pair.id}: title overlaps its summary"
  for clip in snapshot.clippedText do
    if 100 < clip.width || 100 < clip.height then
      errors := errors.push s!"{clip.id}: clipped disclosure text"
  if snapshot.surface == "grafana" then
    if snapshot.summaryHeight == 0 || 17600 < snapshot.summaryHeight then
      errors := errors.push s!"Broadcast summary height: {snapshot.summaryHeight} hundredths of a CSS pixel"
    for role in ["grafana-column", "grafana-value"] do
      if !sameSizeFor snapshot.text role then
        errors := errors.push s!"Missing or inconsistent {role} typography"
    if snapshot.text.any (·.role == "grafana-panel-title") &&
        !sameSizeFor snapshot.text "grafana-panel-title" then
      errors := errors.push "Inconsistent Grafana playback panel headings"
  else if snapshot.surface != "live" then
    errors := errors.push s!"Unsupported surface: {snapshot.surface}"
  return errors

theorem sameLiveHeadingSize (a b : Sample)
    (aRole : a.role = "live-section-title") (bRole : b.role = "live-section-title")
    (aFits : a.fitsScale = true) (bFits : b.fitsScale = true) : a.size = b.size := by
  simp [Sample.fitsScale, aRole, fixedScale] at aFits
  simp [Sample.fitsScale, bRole, fixedScale] at bFits
  exact aFits.1.trans bFits.1.symm

theorem liveBodyNoLargerThanSection (body heading : Sample)
    (bodyRole : body.role = "live-body") (headingRole : heading.role = "live-section-title")
    (bodyFits : body.fitsScale = true) (headingFits : heading.fitsScale = true) :
    body.size ≤ heading.size := by
  simp [Sample.fitsScale, bodyRole] at bodyFits
  simp [Sample.fitsScale, headingRole, fixedScale] at headingFits
  simpa [headingFits.1] using bodyFits.2

-- The previously oversized counters, inconsistent titles and oversized rows
-- exercise the same decision procedure as the browser snapshots.
example : (Sample.mk "Input counter" "live-body" 1800 (some 2800)).fitsScale = false := by decide
example : (Sample.mk "Nested title" "live-detail-title" 1400 (some 2000)).fitsScale = false := by decide
example : (Snapshot.mk "grafana" 0 21600 0 #[] #[
    ⟨"Status", "grafana-column", 1200, none⟩, ⟨"Stopped", "grafana-value", 1400, none⟩
  ] #[] #[]).violations.size = 1 := by native_decide

end bitovp.MonitoringTypography

open Lean bitovp.MonitoringTypography in
def main : IO UInt32 := do
  let input ← (← IO.getStdin).readToEnd
  match do fromJson? (α := Snapshot) (← Json.parse input) with
  | .error message =>
    (← IO.getStderr).putStrLn message
    return 2
  | .ok snapshot =>
    let failures := snapshot.violations
    IO.println (toJson failures).compress
    return if failures.isEmpty then 0 else 1
