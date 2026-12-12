import FileQc.TrackCompleteness

open bitovp.FileQc.TrackCompleteness

private def clean : ScanEvidence := ⟨true, true, false, false, []⟩
private def video : TrackEvidence := ⟨0, .video, true, true⟩
private def firstAudio : TrackEvidence := ⟨1, .audio, true, true⟩
private def secondAudio : TrackEvidence := ⟨2, .audio, true, true⟩
private def tracks : List TrackEvidence := [video, firstAudio, secondAudio]

example : scanComplete clean tracks = true ∧ retainCompleteTrack clean firstAudio = true := by
  decide

-- The video edit does not erase either completed audio track.
example : let scan := { clean with unverifiedPresentation := [0] }
    video.complete scan = false ∧ scanComplete scan tracks = false ∧
      retainCompleteTrack scan firstAudio = true ∧ retainCompleteTrack scan secondAudio = true := by
  decide

-- An authored audio edit still denies its track when decoder EOF and windows agree.
example : let scan := { clean with unverifiedPresentation := [1] }
    scanComplete scan tracks = false ∧ retainCompleteTrack scan firstAudio = false ∧
      retainCompleteTrack scan video = true ∧ retainCompleteTrack scan secondAudio = true := by
  decide

-- EOF and receipt evidence belong to the selected audio track.
example : let scan := { clean with unverifiedPresentation := [0] }
    retainCompleteTrack scan { firstAudio with decoderEofVerified := false } = false ∧
      retainCompleteTrack scan { firstAudio with measurementsVerified := false } = false ∧
      retainCompleteTrack scan secondAudio = true := by
  decide

example : let scan := { clean with unverifiedPresentation := [0] }
    retainCompleteTrack { scan with processSucceeded := false } firstAudio = false ∧
      retainCompleteTrack { scan with progressEnded := false } firstAudio = false ∧
      retainCompleteTrack { scan with decodeError := true } firstAudio = false ∧
      retainCompleteTrack { scan with unscopedError := true } firstAudio = false := by
  decide
