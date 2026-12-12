import FileQc.TrackCompleteness

open bitovp.FileQc.TrackCompleteness

private def clean : ScanEvidence := ⟨true, true, false, false, []⟩
private def video : TrackEvidence := ⟨0, .video, true, true⟩
private def firstAudio : TrackEvidence := ⟨1, .audio, true, true⟩
private def secondAudio : TrackEvidence := ⟨2, .audio, true, true⟩
private def tracks : List TrackEvidence := [video, firstAudio, secondAudio]

example : scanComplete clean tracks = true ∧ retainCompleteAudio clean firstAudio = true := by
  decide

-- The video edit does not erase either completed audio track.
example : let scan := { clean with unverifiedPresentation := [0] }
    video.complete scan = false ∧ scanComplete scan tracks = false ∧
      retainCompleteAudio scan firstAudio = true ∧ retainCompleteAudio scan secondAudio = true := by
  decide

-- An authored audio edit still denies its track when decoder EOF and windows agree.
example : let scan := { clean with unverifiedPresentation := [1] }
    scanComplete scan tracks = false ∧ retainCompleteAudio scan firstAudio = false ∧
      retainCompleteAudio scan secondAudio = true := by
  decide

-- EOF and receipt evidence belong to the selected audio track.
example : let scan := { clean with unverifiedPresentation := [0] }
    retainCompleteAudio scan { firstAudio with decoderEofVerified := false } = false ∧
      retainCompleteAudio scan { firstAudio with measurementsVerified := false } = false ∧
      retainCompleteAudio scan secondAudio = true := by
  decide

example : let scan := { clean with unverifiedPresentation := [0] }
    retainCompleteAudio { scan with processSucceeded := false } firstAudio = false ∧
      retainCompleteAudio { scan with progressEnded := false } firstAudio = false ∧
      retainCompleteAudio { scan with decodeError := true } firstAudio = false ∧
      retainCompleteAudio { scan with unscopedError := true } firstAudio = false := by
  decide
