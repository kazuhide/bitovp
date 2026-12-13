import Lean

open Lean

namespace bitovp.FileQc

/-- Metadata only. The browser adapter checks the container, resolves channel-reference
padding and validates the identifier syntax before invoking this decision. -/
structure ChnaAssignment where
  index : Nat
  uid : String
  trackRef : String
  packRef : String
  deriving FromJson, ToJson

structure AdmUid where
  uid : String
  trackRef : String
  packRef : String
  pcmMatches : Bool
  deriving FromJson, ToJson

structure AdmCoverage where
  channels : Nat
  declaredTracks : Nat
  chna : List ChnaAssignment
  axml : List AdmUid
  deriving FromJson, ToJson

def ChnaAssignment.agrees (track : ChnaAssignment) (a : AdmUid) : Bool :=
  track.uid == a.uid && track.trackRef == a.trackRef &&
    track.packRef == a.packRef && a.pcmMatches

/-- Track indices may repeat across different objects. UIDs must be unambiguous
and the union of the assigned track indices must cover exactly 1..channels. -/
def AdmCoverage.check (input : AdmCoverage) : Bool :=
  let indices := input.chna.map (·.index)
  let binary := input.chna.map (·.uid)
  let xml := input.axml.map (·.uid)
  0 < input.channels && input.channels ≤ 65535 &&
    input.declaredTracks == input.channels &&
    indices.all (fun n => 0 < n && n ≤ input.channels) &&
    (List.range input.channels).all (fun n => indices.contains (n+1)) &&
    decide binary.Nodup && decide xml.Nodup &&
    xml.all (fun uid => binary.contains uid) &&
    input.chna.all (fun track => input.axml.any track.agrees)

theorem adm_complete_channel_coverage (i : AdmCoverage) (ok : i.check = true) (n : Nat) :
    n ∈ i.chna.map (·.index) ↔ 0 < n ∧ n ≤ i.channels := by
  simp only [AdmCoverage.check, Bool.and_eq_true, List.all_eq_true,
    List.contains_iff_mem, List.mem_range, decide_eq_true_eq] at ok
  obtain ⟨⟨⟨⟨⟨⟨_, bounded⟩, covers⟩, _⟩, _⟩, _⟩, _⟩ := ok
  constructor
  · exact bounded n
  · intro h
    obtain ⟨k, rfl⟩ := Nat.exists_eq_succ_of_ne_zero (by omega : n ≠ 0)
    exact covers k (by omega)

theorem adm_uid_uniqueness (i : AdmCoverage) (ok : i.check = true) :
    (i.chna.map (·.uid)).Nodup ∧ (i.axml.map (·.uid)).Nodup := by
  simp only [AdmCoverage.check, Bool.and_eq_true, decide_eq_true_eq] at ok
  exact ⟨ok.1.1.1.2, ok.1.1.2⟩

theorem adm_no_unmatched_assignment (i : AdmCoverage) (ok : i.check = true)
    (track : ChnaAssignment) (present : track ∈ i.chna) :
    ∃ a ∈ i.axml, track.uid = a.uid ∧ track.trackRef = a.trackRef ∧
      track.packRef = a.packRef ∧ a.pcmMatches = true := by
  simp only [AdmCoverage.check, Bool.and_eq_true, List.all_eq_true] at ok
  obtain ⟨a, ha, agrees⟩ := List.any_eq_true.mp (ok.2 track present)
  simp only [ChnaAssignment.agrees, Bool.and_eq_true, beq_iff_eq] at agrees
  exact ⟨a, ha, agrees.1.1.1, agrees.1.1.2, agrees.1.2, agrees.2⟩

theorem adm_no_orphan_xml_uid (i : AdmCoverage) (ok : i.check = true)
    (uid : String) (present : uid ∈ i.axml.map (·.uid)) :
    uid ∈ i.chna.map (·.uid) := by
  simp only [AdmCoverage.check, Bool.and_eq_true, List.all_eq_true, List.contains_iff_mem] at ok
  exact ok.1.2 uid present

end bitovp.FileQc
